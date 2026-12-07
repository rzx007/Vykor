import type { ChildProcess, IOType } from "node:child_process";
import process from "node:process";
import { PassThrough, Writable, type Readable, type Stream } from "node:stream";
import type { Settings } from "@vykor/host-config";
import type { EnvironmentProcess, EnvironmentProcessExecutor } from "@vykor/environment";
import { createProcess, type SandboxPolicy } from "@vykor/sandbox";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import {
  getDefaultEnvironment,
  type StdioServerParameters,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";

export interface SandboxStdioClientTransportOptions extends StdioServerParameters {
  settings?: Settings;
  sessionId?: string;
  policy?: SandboxPolicy;
  processExecutor?: EnvironmentProcessExecutor;
}

type StopSignal = "SIGTERM" | "SIGKILL";

interface StdioProcess {
  pid?: number;
  stdin: Writable | null;
  stdout: Readable | null;
  stderr: Readable | null;
  started: Promise<void>;
  wait(): Promise<void>;
  signal(signal: StopSignal): void | Promise<void>;
  disposeOutput?(): void;
}

const CLOSE_TIMEOUT_MS = 2_000;

/**
 * MCP stdio transport that starts the server through Vykor' process
 * factory, so local SRT and execution-environment rules apply to MCP servers too.
 */
export class SandboxStdioClientTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  private process?: StdioProcess;
  private starting?: Promise<StdioProcess>;
  private closing?: Promise<void>;
  private closeRequested = false;
  private waitingForExit?: Promise<void>;
  private readonly readBuffer = new ReadBuffer();
  private readonly stderrStream: PassThrough | null;

  constructor(private readonly options: SandboxStdioClientTransportOptions) {
    this.stderrStream = options.stderr === "pipe" || options.stderr === "overlapped"
      ? new PassThrough()
      : null;
  }

  async start(): Promise<void> {
    if (this.process || this.starting || this.closing) {
      throw new Error("SandboxStdioClientTransport already started");
    }
    this.closeRequested = false;
    const starting = this.spawn().then(child => {
      this.process = child;
      child.stdin?.on("error", (error: Error) => this.onerror?.(error));
      child.stdout?.on("data", (chunk: Buffer | string) => {
        this.readBuffer.append(Buffer.from(chunk));
        this.processReadBuffer();
      });
      child.stdout?.on("error", (error: Error) => this.onerror?.(error));
      if (this.stderrStream && child.stderr) child.stderr.pipe(this.stderrStream);
      void this.waitForExit(child).catch(() => {});
      if (this.closeRequested) void this.close().catch(() => {});
      return child;
    });
    this.starting = starting;
    try {
      const child = await starting;
      if (!this.closeRequested) await child.started;
      if (this.closeRequested || this.process !== child) throw new Error("MCP stdio process closed during startup");
    } finally {
      this.starting = undefined;
    }
  }

  private async spawn(): Promise<StdioProcess> {
    const cwd = this.options.cwd ?? process.cwd();
    const env = {
      ...getDefaultEnvironment(),
      ...this.options.env,
    };
    const stderr = this.stderrStream ? "pipe" : this.options.stderr ?? "inherit";
    const argv = [this.options.command, ...(this.options.args ?? [])];
    const reportError = (error: Error) => this.onerror?.(error);
    if (this.options.processExecutor) {
      return adaptEnvironmentProcess(
        await this.options.processExecutor.execProcess(argv, { cwd, env }),
        reportError,
      );
    }
    return adaptLocalProcess(await createProcess(argv, {
        cwd,
        settings: this.options.settings,
        sessionId: this.options.sessionId,
        policy: this.options.policy,
        env,
        stdio: ["pipe", "pipe", stderr as IOType],
        detached: false,
    }), reportError);
  }

  get stderr(): Stream | null {
    return this.stderrStream ?? this.process?.stderr ?? null;
  }

  get pid(): number | null {
    return this.process?.pid ?? null;
  }

  close(): Promise<void> {
    this.closeRequested = true;
    return this.closing ??= this.closeProcess().finally(() => { this.closing = undefined; });
  }

  private async closeProcess(): Promise<void> {
    const child = this.process ?? (this.starting && await withinCloseTimeout(this.starting.catch(() => undefined)));
    if (!child || this.process !== child) return;
    let failure: unknown;
    const confirmExit = async () => {
      try {
        await withinCloseTimeout(this.waitForExit(child));
        return true;
      } catch (error) {
        failure = error;
        return false;
      }
    };

    try { child.stdin?.end(); } catch (error) { failure = error; }
    if (await confirmExit()) return;
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      try {
        await withinCloseTimeout(Promise.resolve(child.signal(signal)));
      } catch (error) {
        failure = error;
      }
      if (await confirmExit()) return;
    }
    throw new Error("Could not confirm that the MCP stdio process exited", { cause: failure });
  }

  private waitForExit(child: StdioProcess): Promise<void> {
    if (this.process !== child) return Promise.resolve();
    return this.waitingForExit ??= Promise.resolve().then(() => child.wait()).then(() => {
      this.process = undefined;
      this.waitingForExit = undefined;
      child.disposeOutput?.();
      this.readBuffer.clear();
      this.onclose?.();
    }, error => {
      this.waitingForExit = undefined;
      this.onerror?.(error instanceof Error ? error : new Error(String(error)));
      throw error;
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const stdin = this.process?.stdin;
    if (!stdin || this.closeRequested) throw new Error("Not connected");
    const json = serializeMessage(message);
    await new Promise<void>((resolve) => {
      if (stdin.write(json)) resolve();
      else stdin.once("drain", resolve);
    });
  }

  private processReadBuffer(): void {
    while (true) {
      try {
        const message = this.readBuffer.readMessage();
        if (message === null) break;
        this.onmessage?.(message);
      } catch (error) {
        this.onerror?.(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }
}

function adaptLocalProcess(child: ChildProcess, onerror: (error: Error) => void): StdioProcess {
  const started = new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("close", (code, signal) => {
      reject(new Error(`MCP stdio process exited before startup: code=${code ?? "null"} signal=${signal ?? "null"}`));
    });
    child.on("error", (error: Error) => {
      reject(error);
      onerror(error);
    });
    setImmediate(() => {
      if (child.pid !== undefined) resolve();
    });
  });
  // Closing during startup can bypass the caller's wait for the spawn event.
  void started.catch(() => {});
  const exited = new Promise<void>(resolve => { child.once("close", () => resolve()); });
  return {
    pid: child.pid,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    started,
    wait: () => exited,
    signal(signal) { child.kill(signal); },
  };
}

function adaptEnvironmentProcess(process: EnvironmentProcess, onerror: (error: Error) => void): StdioProcess {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      try { process.write(chunk); callback(); } catch (error) { callback(error as Error); }
    },
    final(callback) {
      try { process.end(); callback(); } catch (error) { callback(error as Error); }
    },
  });
  const stop = process.onOutput((chunk) => stdout.write(chunk));
  const stopErrors = process.onErrorOutput?.((chunk) => stderr.write(chunk));
  const waitForClose = process.waitForClose?.bind(process);
  if (waitForClose) {
    void process.wait().catch(error => {
      onerror(error instanceof Error ? error : new Error(String(error)));
    }).catch(() => {});
  }
  return {
    pid: process.pid,
    stdin, stdout, stderr,
    started: Promise.resolve(),
    wait: waitForClose ?? (async () => { await process.wait(); }),
    signal: () => process.signal("terminate"),
    disposeOutput() {
      stop();
      stopErrors?.();
      stdout.end();
      stderr.end();
    },
  };
}

async function withinCloseTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("MCP stdio process shutdown timed out")), CLOSE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
