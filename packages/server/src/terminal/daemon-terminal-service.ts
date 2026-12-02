import { resolve } from "node:path";
import { sessionSettingsRoot } from "../runtime/session-settings-root.js";

import type { Settings } from "@vykor/host-config";
import type {
  ExecutionEnvironmentConsumer,
  ExecutionEnvironmentHandle,
} from "@vykor/environment";
import type {
  TerminalProvider,
  TerminalCreateRequest,
  TerminalEventListener,
  TerminalReadRequest,
  TerminalReadResult,
  TerminalResizeRequest,
  TerminalSessionInfo,
  TerminalSignalRequest,
  TerminalSource,
  TerminalWaitRequest,
  TerminalWaitResult,
  TerminalWriteRequest,
} from "@vykor/terminal";
import {
  LocalTerminalProvider,
  terminalCommandArgs,
  type LocalTerminalProviderOptions,
} from "@vykor/terminal-node";
import type { ProjectRecord, SessionRecord } from "@vykor/domain-contracts/sessions";
import { ApplicationError } from "../shared/application-error.js";
import { DaemonOperationUnavailableError, type DaemonOperationGate } from "../application/control/daemon-operation-gate.js";
import { resolvePreferredTerminalShell, terminalShellFileError } from "./detect-terminal-shells.js";

export interface ListDaemonTerminalsOptions {
  projectId?: string;
  sessionId?: string;
  source?: TerminalSource;
}

export interface DaemonTerminalSessionScopeQueries {
  getProject(projectId: string): ProjectRecord | undefined;
  getSession(sessionId: string): SessionRecord | undefined;
}

export interface DaemonTerminalServiceOptions {
  operationGate?: Pick<DaemonOperationGate, "enter">;
  getSettingsForCwd?(cwd: string): Promise<Settings>;
  acquireEnvironment?(
    session: SessionRecord,
    settings: Settings,
    consumer: ExecutionEnvironmentConsumer,
  ): Promise<ExecutionEnvironmentHandle>;
  spawnPty?: LocalTerminalProviderOptions["spawnPty"];
}

interface ResolvedTerminalRequest {
  scope: TerminalCreateRequest["scope"];
  cwd: string;
  projectId?: string;
  session?: SessionRecord;
}

export class DaemonTerminalService {
  private readonly provider: LocalTerminalProvider;

  constructor(
    private readonly store: DaemonTerminalSessionScopeQueries,
    private readonly options: DaemonTerminalServiceOptions = {},
  ) {
    this.provider = new LocalTerminalProvider({
      resolveCwd: async (input) => this.resolveRequest(input).cwd,
      resolveSessionInfo: (input) => {
        const resolved = this.resolveRequest(input);
        return {
          ...(resolved.projectId ? { projectId: resolved.projectId } : {}),
          ...(resolved.session ? { sessionId: resolved.session.id } : {}),
        };
      },
      resolveTarget: async (input, _cwd, terminalId) =>
        await this.resolveEnvironmentTarget(input, terminalId),
      spawnPty: options.spawnPty,
    });
  }

  async create(input: TerminalCreateRequest, assertAllowed?: (target: ResolvedTerminalRequest) => void): Promise<TerminalSessionInfo> {
    const resolved = this.resolveRequest(input);
    assertAllowed?.(resolved);
    let lease;
    try {
      lease = this.options.operationGate?.enter({
        sessionId: resolved.session?.id ?? `project:${resolved.projectId}`,
        cwd: resolved.cwd,
      });
    } catch (error) {
      if (error instanceof DaemonOperationUnavailableError) throw new DaemonTerminalError(409, error.message);
      throw error;
    }
    try {
      const shell = input.runtime === "local" ? selectTerminalShell(input, "native") : {};
      return await this.provider.create({ ...input, ...shell, cwd: resolved.cwd, scope: resolved.scope, source: input.source ?? "user" },
        assertAllowed && (() => {
          const current = this.resolveRequest({ ...input, cwd: resolved.cwd });
          assertAllowed(current);
          if (current.projectId !== resolved.projectId)
            throw new DaemonTerminalError(409, "The terminal project changed during startup.");
        }));
    } finally { lease?.release(); }
  }

  hasActive(scope: { projectId?: string; sessionId?: string }): boolean {
    return this.provider.hasActive(scope);
  }

  async list(options: ListDaemonTerminalsOptions = {}): Promise<TerminalSessionInfo[]> {
    return (await this.provider.list()).filter((terminal) => {
      if (options.projectId && terminal.projectId !== options.projectId) return false;
      if (options.sessionId && terminal.sessionId !== options.sessionId) return false;
      if (options.source && terminal.source !== options.source) return false;
      return true;
    });
  }

  async get(terminalId: string): Promise<TerminalSessionInfo> {
    const terminal = await this.provider.get(terminalId);
    if (!terminal) throw new DaemonTerminalError(404, `Terminal ${terminalId} does not exist.`);
    return terminal;
  }

  async write(input: TerminalWriteRequest): Promise<void> {
    await this.provider.write(input);
  }

  async resize(input: TerminalResizeRequest): Promise<void> {
    await this.provider.resize(input);
  }

  async read(input: TerminalReadRequest): Promise<TerminalReadResult> {
    return await this.provider.read(input);
  }

  async wait(input: TerminalWaitRequest): Promise<TerminalWaitResult> {
    return await this.provider.wait(input);
  }

  async signal(input: TerminalSignalRequest): Promise<void> {
    await this.provider.signal(input);
  }

  async close(terminalId: string): Promise<void> {
    await this.get(terminalId);
    await this.provider.kill(terminalId);
  }

  subscribe(listener: TerminalEventListener): () => void {
    return this.provider.subscribe(listener);
  }

  providerForSession(session: SessionRecord): TerminalProvider {
    return {
      create: input => this.create({ ...input, scope: { kind: "session", sessionId: session.id }, runtime: this.options.acquireEnvironment ? "environment" : "local", source: "agent" }),
      get: id => this.provider.get(id),
      list: () => this.list({ sessionId: session.id, source: "agent" }),
      read: input => this.provider.read(input),
      wait: input => this.provider.wait(input),
      write: input => this.write(input),
      resize: input => this.resize(input),
      signal: input => this.signal(input),
      kill: id => this.close(id),
      subscribe: listener => this.subscribe(listener),
    };
  }

  async dispose(): Promise<void> {
    await this.provider.dispose();
  }

  private resolveRequest(input: TerminalCreateRequest): ResolvedTerminalRequest {
    const scope = input.scope;

    let cwd: string;
    let projectId: string | undefined;
    let session: SessionRecord | undefined;
    if (scope.kind === "session") {
      session = this.store.getSession(scope.sessionId);
      if (!session) throw new DaemonTerminalError(404, `Session not found: ${scope.sessionId}`);
      projectId = session.projectId;
      cwd = session.cwd;
    } else {
      projectId = scope.projectId;
      const project = this.store.getProject(projectId);
      if (!project) throw new DaemonTerminalError(404, `Project not found: ${projectId}`);
      cwd = project.path;
    }
    if (input.cwd && resolve(input.cwd) !== resolve(cwd)) {
      throw new DaemonTerminalError(400, "Terminal cwd does not match its trusted scope.");
    }
    return {
      scope,
      cwd,
      ...(projectId ? { projectId } : {}),
      ...(session ? { session } : {}),
    };
  }

  private async resolveEnvironmentTarget(input: TerminalCreateRequest, terminalId: string) {
    if (!this.options.getSettingsForCwd || !this.options.acquireEnvironment) {
      throw new DaemonTerminalError(503, "Sandbox terminal environment is not configured.");
    }
    const resolved = this.resolveRequest(input);
    const session = resolved.session ?? ({
      id: `terminal:${terminalId}`,
      cwd: resolved.cwd,
      ...(resolved.projectId ? { projectId: resolved.projectId } : {}),
    } as SessionRecord);
    const settings = await this.options.getSettingsForCwd(resolved.session ? sessionSettingsRoot(resolved.session) : resolved.cwd);
    const lease = await this.options.acquireEnvironment(
      session,
      settings,
      { kind: "terminal", id: terminalId },
    );
    try {
      const selected = selectTerminalShell(input, lease.info?.kind === "wsl" ? "wsl" : "native");
      const shell = selected.shell ?? (input.command ? lease.info.shellDescriptor.executable : undefined);
      const target = await lease.terminal.prepare({
        cwd: lease.workspace.executionRoot,
        shell,
        owner: { kind: "terminal", id: terminalId },
        shellArgs: input.command ? terminalCommandArgs(shell!, input.command) : selected.shellArgs,
        env: input.env,
        cols: input.cols,
        rows: input.rows,
      });
      let closed = false;
      return {
        ...target,
        close: async () => {
          if (closed) return;
          closed = true;
          try {
            await target.close();
          } finally {
            await lease.release();
          }
        },
      };
    } catch (error) {
      await lease.release();
      throw error;
    }
  }
}

function selectTerminalShell(input: TerminalCreateRequest, environment: "native" | "wsl") {
  const { shell, shellArgs, shellPreferences } = input;
  if (shell?.trim() || !shellPreferences) return { shell, shellArgs };
  const preference = shellPreferences[environment];
  if (preference) {
    if (environment === "native") {
      const error = terminalShellFileError(preference.executable);
      if (error) throw new DaemonTerminalError(400, error);
    }
    return { shell: preference.executable, shellArgs: input.command ? shellArgs : preference.args ?? shellArgs };
  }
  if (environment === "native" && shellPreferences.nativeId) {
    const executable = resolvePreferredTerminalShell(shellPreferences.nativeId);
    if (!executable) throw new DaemonTerminalError(400, "已保存的 Shell 不可用，请在终端设置中重新选择。");
    return { shell: executable, shellArgs };
  }
  return { shell, shellArgs };
}

export class DaemonTerminalError extends ApplicationError {
  constructor(status: number, message: string) {
    super(status, message);
    this.name = "DaemonTerminalError";
  }
}
