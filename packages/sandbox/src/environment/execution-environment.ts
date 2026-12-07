import type { ChildProcess } from "node:child_process";
import { realpath } from "node:fs/promises";
import { homedir, platform, tmpdir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Settings } from "@vykor/host-config";
import type {
  EnvironmentFileSystem,
  EnvironmentPathResolver,
  EnvironmentProcess,
  EnvironmentProcessExecutor,
  EnvironmentTerminalFactory,
  ExecutionEnvironmentHandle,
  WorkspaceBinding,
} from "@vykor/environment";
import type { ResolvedExecutionEnvironmentConfig } from "../configuration/execution-config.js";
import { signalProcessTree } from "../process/process-control.js";
import { createProcess, createShellProcess, resolveHostShellLauncher, resolveShellDescriptor } from "../process/shell.js";
import type { ShellDescriptor } from "@vykor/environment";
import { createWslPathResolver, preflightWsl, spawnWslProcess, type WslEnvironmentFacts } from "./wsl-environment.js";
import { settingsForApprovalMode, settingsForExecutionDirectory } from "../policy/approval-policy.js";

const PROCESS_OUTPUT_DRAIN_TIMEOUT_MS = 3_000;

export interface CreateExecutionEnvironmentInput {
  config: ResolvedExecutionEnvironmentConfig;
  settings: Settings;
  binding: WorkspaceBinding;
  sessionId: string;
  userSkillsRoot: string;
  onEvent?: (event: "preflight" | "probe" | "ready") => void;
  /** Host-resolved secrets; never included in environment facts or model metadata. */
  env?: Record<string, string>;
}

export interface CreateExecutionEnvironmentDependencies {
  createShellProcess?: typeof createShellProcess;
  createProcess?: typeof createProcess;
  preflightWsl?: typeof preflightWsl;
  spawnWslProcess?: typeof spawnWslProcess;
}

export async function createExecutionEnvironment(
  input: CreateExecutionEnvironmentInput,
  dependencies: CreateExecutionEnvironmentDependencies = {},
): Promise<ExecutionEnvironmentHandle> {
  input.onEvent?.("preflight");
  const kind = input.config.kind;
  if (kind !== "local" && kind !== "wsl") {
    throw new Error(`Unsupported execution environment: ${String(kind)}`);
  }
  if (input.config.kind === "wsl") {
    const facts = await (dependencies.preflightWsl ?? preflightWsl)({ distribution: input.settings.agentEnvironment?.distribution });
    input.onEvent?.("probe");
    const handle = createWslHandle(input, dependencies, facts);
    input.onEvent?.("ready");
    return handle;
  }
  input.onEvent?.("probe");
  const handle = await createLocalHandle(input, dependencies);
  input.onEvent?.("ready");
  return handle;
}

function createWslHandle(input: CreateExecutionEnvironmentInput, dependencies: CreateExecutionEnvironmentDependencies, facts: WslEnvironmentFacts): ExecutionEnvironmentHandle {
  const process = createWslProcessExecutor(input, dependencies);
  const paths = createWslPathResolver(input.binding, process);
  const shellDescriptor: ShellDescriptor = {
    family: "posix", dialect: "posix-sh", executable: input.settings.agentEnvironment?.shell?.executable ?? "/bin/sh", argsPrefix: input.settings.agentEnvironment?.shell?.args.length ? input.settings.agentEnvironment.shell.args : ["-lc"],
    displayName: "POSIX Shell", pathStyle: "posix", tempDir: "/tmp",
    capabilities: { conditionalAndOr: true, supportsLoginShell: true },
  };
  return {
    info: {
      kind: "wsl", hostOs: "Windows", executionOs: "Linux", shell: shellDescriptor.executable,
      shellDialect: "posix", pathStyle: "posix", cwd: input.binding.executionRoot,
      homeDir: facts.homeDir, ...(facts.shell ? { userShell: facts.shell } : {}), tempDir: "/tmp",
      mounts: [{ path: input.binding.executionRoot, mode: "rw", purpose: "workspace" }],
      networkMode: "host", limitations: ["WSL filesystem project roots are not supported yet"],
      shellDescriptor,
    },
    workspace: input.binding,
    process,
    terminal: {
      async prepare(options) {
        const cwd = (await paths.resolve(options.cwd ?? input.binding.executionRoot, "execute")).executionPath;
        const distribution = input.settings.agentEnvironment?.distribution;
        const shell = options.shell?.trim();
        const env = { ...input.settings.agentEnvironment?.env, ...input.env, ...options.env };
        const args = [...(distribution ? ["--distribution", distribution] : []), "--cd", cwd];
        if (shell || Object.keys(env).length) args.push("--exec", "/usr/bin/env", ...Object.entries(env).map(([key, value]) => `${key}=${value}`), shell || facts.shell || "/bin/sh", ...(options.shellArgs ?? ["-i"]));
        return {
          command: "wsl.exe", args, hostCwd: input.binding.hostRoot,
          executionCwd: cwd, shell: shell || facts.shell || "/bin/sh", environmentKind: "wsl", ...(distribution ? { distribution } : {}), async signal() {}, async close() {},
        };
      },
    },
    files: unavailableFileSystem(), paths, async release() {},
  };
}

function createWslProcessExecutor(input: CreateExecutionEnvironmentInput, dependencies: CreateExecutionEnvironmentDependencies): EnvironmentProcessExecutor {
  const run = dependencies.spawnWslProcess ?? spawnWslProcess;
  const environment = input.settings.agentEnvironment;
  return {
    async execShell(command, options = {}) {
      return adaptChildProcess(run({ argv: [environment?.shell?.executable ?? "/bin/sh", ...(environment?.shell?.args.length ? environment.shell.args : ["-lc"]), command], cwd: options.cwd ?? input.binding.executionRoot,
        distribution: environment?.distribution, env: { ...environment?.env, ...input.env, ...options.env }, signal: options.signal }));
    },
    async execProcess(argv, options = {}) {
      return adaptChildProcess(run({ argv, cwd: options.cwd ?? input.binding.executionRoot, distribution: environment?.distribution, env: { ...environment?.env, ...input.env, ...options.env }, signal: options.signal }));
    },
  };
}

async function createLocalHandle(input: CreateExecutionEnvironmentInput, dependencies: CreateExecutionEnvironmentDependencies): Promise<ExecutionEnvironmentHandle> {
  const shellDescriptor = await resolveShellDescriptor({ platform: platform(), tempDir: tmpdir(), configuredExecutable: input.settings.agentEnvironment?.shell?.executable });
  if (input.settings.agentEnvironment?.shell?.args.length) shellDescriptor.argsPrefix = [...input.settings.agentEnvironment.shell.args];
  return {
    info: {
      kind: "local", hostOs: hostOsName(), executionOs: hostOsName(),
      shell: [shellDescriptor.executable, ...shellDescriptor.argsPrefix].join(" "),
      shellDialect: shellDescriptor.family === "powershell" ? "powershell" : shellDescriptor.family === "cmd" ? "cmd" : "posix",
      pathStyle: shellDescriptor.pathStyle, cwd: input.binding.executionRoot,
      homeDir: homedir(), tempDir: tmpdir(),
      mounts: [{ path: input.binding.executionRoot, mode: "rw", purpose: "workspace" }],
      networkMode: "host", limitations: [],
      shellDescriptor,
    },
    workspace: input.binding,
    process: createLocalProcessExecutor(input, dependencies, shellDescriptor),
    terminal: createLocalTerminalFactory(input), files: unavailableFileSystem(),
    paths: createLocalPathResolver(input.binding), async release() {},
    withFullAccess(this: ExecutionEnvironmentHandle, enabled: boolean) {
      const captured = { ...input, settings: settingsForApprovalMode(input.settings, enabled ? "full_access" : "ask") };
      return { ...this,
        process: createLocalProcessExecutor(captured, dependencies, shellDescriptor),
        terminal: createLocalTerminalFactory(captured),
      };
    },
  };
}

function createLocalTerminalFactory(input: CreateExecutionEnvironmentInput): EnvironmentTerminalFactory {
  return { async prepare(options) {
    const launcher = resolveHostShellLauncher();
    const command = options.shell?.trim() || input.settings.terminal?.localShell || (launcher.kind === "posix-sh" ? "/bin/sh" : launcher.bin);
    return { command, args: options.shellArgs ?? [], env: { ...input.settings.agentEnvironment?.env, ...input.env, ...options.env }, hostCwd: options.cwd ?? input.binding.hostRoot, executionCwd: options.cwd ?? input.binding.executionRoot, shell: command, environmentKind: "native", async signal() {}, async close() {} };
  } };
}

function createLocalProcessExecutor(input: CreateExecutionEnvironmentInput, dependencies: CreateExecutionEnvironmentDependencies, shellDescriptor: ShellDescriptor): EnvironmentProcessExecutor {
  return {
    async execShell(command, options = {}) {
      return adaptChildProcess(await (dependencies.createShellProcess ?? createShellProcess)(command, {
        cwd: options.cwd ?? input.binding.hostRoot, workspaceRoot: input.binding.hostRoot, sessionId: input.sessionId,
        settings: settingsForExecutionDirectory(input.settings, options.cwd === options.approvedExecutionCwd ? options.cwd : undefined),
        env: { ...input.settings.agentEnvironment?.env, ...input.env, ...options.env }, signal: options.signal, stdio: ["pipe", "pipe", "pipe"], shellDescriptor,
      }));
    },
    async execProcess(argv, options = {}) {
      return adaptChildProcess(await (dependencies.createProcess ?? createProcess)(argv, {
        cwd: options.cwd ?? input.binding.hostRoot, workspaceRoot: input.binding.hostRoot, sessionId: input.sessionId, settings: input.settings,
        env: { ...input.settings.agentEnvironment?.env, ...input.env, ...options.env }, signal: options.signal, stdio: ["pipe", "pipe", "pipe"],
      }));
    },
  };
}

function adaptChildProcess(child: ChildProcess): EnvironmentProcess {
  const listeners = new Set<(chunk: Uint8Array) => void>();
  const errorListeners = new Set<(chunk: Uint8Array) => void>();
  const pending: Uint8Array[] = [];
  const pendingErrors: Uint8Array[] = [];
  const emit = (chunk: Buffer) => {
    if (listeners.size === 0) {
      pending.push(chunk);
      return;
    }
    for (const listener of listeners) listener(chunk);
  };
  const emitError = (chunk: Buffer) => {
    if (errorListeners.size === 0) { pendingErrors.push(chunk); return; }
    for (const listener of errorListeners) listener(chunk);
  };
  child.stdout?.on("data", emit); child.stderr?.on("data", emitError);
  const result = new Promise<{ exitCode: number | null; signal?: string }>((resolveResult, reject) => {
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    // Descendants can retain inherited pipes after the command itself exits.
    // Still wait for normal trailing output, but never let that hold a Run forever.
    child.once("exit", () => {
      drainTimer = setTimeout(() => {
        reject(new Error("Process exited but its output did not close within 3000 ms; output may be incomplete and descendant processes may still be running."));
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, PROCESS_OUTPUT_DRAIN_TIMEOUT_MS);
      drainTimer.unref?.();
    });
    child.once("error", error => {
      clearTimeout(drainTimer);
      reject(error);
    });
    child.once("close", (exitCode, signal) => {
      clearTimeout(drainTimer);
      resolveResult({ exitCode, ...(signal ? { signal } : {}) });
    });
  });
  // Consumers may subscribe to output before starting to wait for completion.
  void result.catch(() => {});
  const closed = new Promise<void>(resolve => { child.once("close", () => resolve()); });
  return {
    ...(child.pid ? { pid: child.pid } : {}), write: (data) => { child.stdin?.write(data); },
    end: () => { child.stdin?.end(); }, onOutput(listener) {
      listeners.add(listener);
      for (const chunk of pending.splice(0)) listener(chunk);
      return () => listeners.delete(listener);
    },
    onErrorOutput(listener) {
      errorListeners.add(listener);
      for (const chunk of pendingErrors.splice(0)) listener(chunk);
      return () => errorListeners.delete(listener);
    },
    wait: () => result,
    waitForClose: () => closed,
    async signal(signal) { signalProcessTree(child, signal === "interrupt" ? "SIGINT" : "SIGKILL"); },
  };
}

function createLocalPathResolver(binding: WorkspaceBinding): EnvironmentPathResolver {
  return {
    async canonicalize(path, signal) {
      signal?.throwIfAborted();
      try {
        return await realpath(isAbsolute(path) ? path : resolve(binding.executionRoot, path));
      } finally {
        signal?.throwIfAborted();
      }
    },
    async resolve(path) {
      const executionPath = isAbsolute(path) ? resolve(path) : resolve(binding.executionRoot, path);
      const rel = relative(binding.executionRoot, executionPath);
      const inWorkspace = rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
      return { executionPath, hostPath: executionPath, mountPurpose: inWorkspace ? "workspace" : "unmounted", ...(inWorkspace ? { mountMode: "rw" as const } : {}) };
    },
    presentHostPath: (path) => resolve(path), toHostPath: (path) => resolve(path),
  };
}

function unavailableFileSystem(): EnvironmentFileSystem {
  const unavailable = async (): Promise<never> => { throw new Error("Environment file operations are not configured"); };
  return { stat: unavailable, listDir: unavailable, readText: unavailable, readBytes: unavailable, writeText: unavailable, writeBytes: unavailable, createTextExclusive: unavailable, writeTextAtomic: unavailable, removeFile: unavailable, glob: unavailable, grep: unavailable };
}

function hostOsName(): string {
  if (platform() === "win32") return "Windows";
  if (platform() === "darwin") return "macOS";
  return "Linux";
}
