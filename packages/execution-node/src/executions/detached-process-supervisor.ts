import type { ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { isDeepStrictEqual } from "node:util";
import type { Settings } from "@vykor/host-config";
import {
  createProcess,
  createShellProcess,
  settingsForExecutionDirectory,
  type SandboxPolicy,
} from "@vykor/sandbox";
import type {
  AwaitExecutionResult,
  DetachedProcessExecution,
  ExecutionEvent,
  ProcessCompletionListener,
  ProcessExecutionListener,
  StartAgentProcessOptions,
  StartShellExecutionOptions,
  ShellAdmissionPorts,
} from "./types.js";
import { appendBoundedOutput } from "./bounded-output-file.js";
import {
  adaptEnvironmentProcess,
  defaultTasksDir,
  encodeWorkerPayload,
  isTerminal,
  killProcessTree,
  terminateProcess,
  writeToStdin,
} from "./process-support.js";

const MAX_OUTPUT_BYTES = 12_000;
const STOP_GRACE_MS = 3_000;

interface RunState {
  child: ChildProcess;
  closed: Promise<void>;
  stopWork?: Promise<DetachedProcessExecution>;
  /** Monotonically increasing per restart; stale watchers ignore terminal updates. */
  generation: number;
}

/**
 * Supervise locally spawned non-PTY shell, dream, and explicit Agent processes.
 * Framework child Agent handles belong to their ChildManager.
 */
export class DetachedProcessSupervisor {
  private executions = new Map<string, DetachedProcessExecution>();
  private states = new Map<string, RunState>();
  private generations = new Map<string, number>();
  private writeChains = new Map<string, Promise<void>>();
  private completionListeners = new Map<string, ProcessCompletionListener>();
  private executionListeners = new Map<string, ProcessExecutionListener>();
  private idCounter = 0;
  private readonly tasksDir: string;
  private taskSettings = new Map<string, Settings>();
  private taskPolicies = new Map<string, SandboxPolicy>();
  private shellStartPromises = new Map<string, { options: StartShellExecutionOptions; promise: Promise<DetachedProcessExecution>; stopRequested: boolean; ports?: ShellAdmissionPorts; release?: () => Promise<void>; releasePromise?: Promise<void>; stopPromise?: Promise<DetachedProcessExecution> }>();
  private readonly starts = new Set<Promise<RunState>>();
  private closing = false;
  private closePromise?: Promise<void>;

  constructor(tasksDir?: string) {
    // Lazily fall back to a temp dir if core paths are unavailable; callers in
    // tests pass an explicit dir.
    this.tasksDir = tasksDir ?? defaultTasksDir();
  }

  // ── creation ────────────────────────────────────────────

  /**
   * Start a background shell task.
   *
   * Positional form: `startShellExecution(command, description, cwd)`.
   * Options form supports `argv` (direct-exec, no shell) and `env`.
   */
  async startShellExecution(command: string, description: string, cwd: string): Promise<DetachedProcessExecution>;
  async startShellExecution(options: StartShellExecutionOptions, ports?: ShellAdmissionPorts): Promise<DetachedProcessExecution>;
  async startShellExecution(
    commandOrOptions: string | StartShellExecutionOptions,
    descriptionOrPorts?: string | ShellAdmissionPorts,
    cwd?: string,
  ): Promise<DetachedProcessExecution> {
    this.assertOpen();
    const opts: StartShellExecutionOptions =
      typeof commandOrOptions === "string"
        ? { command: commandOrOptions, description: descriptionOrPorts as string, cwd: cwd! }
        : commandOrOptions;

    if (opts.command == null && opts.argv == null) {
      throw new Error("startShellExecution requires either command or argv");
    }
    if (opts.command != null && opts.argv != null) {
      throw new Error("startShellExecution accepts only one of command or argv");
    }

    const id = opts.id ?? `task_${++this.idCounter}`;
    const ports = typeof descriptionOrPorts === "object" ? descriptionOrPorts : undefined;
    const starting = this.shellStartPromises.get(id);
    if (starting) {
      const normalize = ({ processExecutor: _processExecutor, signal: _signal, ...rest }: StartShellExecutionOptions) => rest;
      if (!isDeepStrictEqual(normalize(starting.options), normalize(opts))) throw new Error(`Execution request identity conflict: ${id}`);
      return await starting.promise;
    }
    const existing = this.executions.get(id);
    if (existing) {
      if (!this.matchesShellRequest(existing, opts)) throw new Error(`Execution request identity conflict: ${id}`);
      return existing;
    }
    const entry = { options: { ...opts }, stopRequested: false, ports, promise: undefined as unknown as Promise<DetachedProcessExecution> };
    this.shellStartPromises.set(id, entry);
    entry.promise = Promise.resolve().then(() => this.startShellExecutionOnce(id, opts, ports));
    return await entry.promise;
  }

  private async startShellExecutionOnce(id: string, opts: StartShellExecutionOptions, ports?: ShellAdmissionPorts): Promise<DetachedProcessExecution> {
    const entry = this.shellStartPromises.get(id)!;
    const outputFile = join(this.tasksDir, `${id}.log`);
    const task: DetachedProcessExecution = { id, backend: "detached_process", type: opts.type ?? "shell", status: "pending", description: opts.description, cwd: opts.cwd, sessionId: opts.sessionId,
      command: opts.command, argv: opts.argv ? [...opts.argv] : undefined, env: opts.env ? { ...opts.env } : undefined, outputFile, createdAt: Date.now(), metadata: {} };
    this.executions.set(id, task);
    if (opts.settings) this.taskSettings.set(id, opts.settings);
    if (opts.policy) this.taskPolicies.set(id, opts.policy);
    let admitted = !ports;
    try {
      opts.signal?.throwIfAborted();
      await ports?.reserve({ ...opts, id });
      const archived = await ports?.load(id);
      admitted = true;
      if (archived && isTerminal(archived.status)) { this.executions.delete(id); this.shellStartPromises.delete(id); return archived; }
      this.ensureTasksDir();
      writeFileSync(outputFile, "");
      this.notifyExecutionEvent(task, "created");
      const environment = await (ports?.acquireEnvironment({ ...opts, id }) ?? Promise.resolve({ launch: opts, release: async () => {} }));
      entry.release = environment.release;
      if (entry.stopRequested || this.closing || opts.signal?.aborted) {
        await this.releaseAdmission(id);
        task.status = "stopped"; task.finishedAt = Date.now();
        await this.saveProjection(task); await this.notifyCompletion(task);
        return task;
      }
      const launch = environment.launch;
      task.command = launch.command; task.argv = launch.argv; task.env = launch.env;
      task.status = "running"; task.startedAt = Date.now();
      await this.saveProjection(task);
      opts.signal?.throwIfAborted();
      await this.startProcess(id, launch);
      if (entry.stopRequested) return await this.stopStartedExecution(id);
      return task;
    } catch (error) {
      if (!admitted) {
        this.executions.delete(id);
        this.shellStartPromises.delete(id);
        this.taskSettings.delete(id);
        this.taskPolicies.delete(id);
        throw error;
      }
      const state = this.states.get(id);
      if (state) {
        task.status = "stopping";
        await this.terminateState(state);
        this.states.delete(id);
      }
      await this.releaseAdmission(id);
      task.status = entry.stopRequested || opts.signal?.aborted ? "stopped" : "failed";
      task.exitCode = 1; task.finishedAt = Date.now(); task.metadata.status_note = error instanceof Error ? error.message : String(error);
      try { appendBoundedOutput(outputFile, `[spawn error] ${task.metadata.status_note}\n`); } catch { /* admission may have failed before log creation */ }
      await this.saveProjection(task); await this.notifyCompletion(task);
      throw error;
    }
  }

  private async releaseAdmission(id: string): Promise<void> {
    const entry = this.shellStartPromises.get(id);
    if (!entry?.release) return;
    entry.releasePromise ??= entry.release();
    await entry.releasePromise;
  }

  private async saveProjection(task: DetachedProcessExecution): Promise<void> {
    try { await this.shellStartPromises.get(task.id)?.ports?.save({ ...task, metadata: { ...task.metadata } }); }
    catch (error) {
      if (!isTerminal(task.status)) throw error;
      task.metadata.projectionError = error instanceof Error ? error.message : String(error);
    }
  }

  private matchesShellRequest(
    task: DetachedProcessExecution,
    opts: StartShellExecutionOptions,
  ): boolean {
    return task.type === (opts.type ?? "shell") &&
      task.description === opts.description &&
      task.cwd === opts.cwd &&
      task.sessionId === opts.sessionId &&
      task.command === opts.command &&
      isDeepStrictEqual(task.argv, opts.argv) &&
      isDeepStrictEqual(task.env, opts.env) &&
      isDeepStrictEqual(this.taskSettings.get(task.id), opts.settings) &&
      isDeepStrictEqual(this.taskPolicies.get(task.id), opts.policy);
  }

  /**
   * Start a local agent task as a subprocess.
   *
   * Positional form: `startAgentProcess(prompt, description, cwd, model?)`.
   *
   * The agent's concrete command is the swarm's responsibility (Phase D): this
   * manager only spawns whatever `argv`/`command` it is handed and wires it
   * into the same execution/output/stop machinery. When neither `argv` nor
   * `command` is supplied the task is NOT silently left pending — it is marked
   * `failed` with `metadata.needs_argv = "1"` and a clear log line, so callers
   * (and the eventual swarm dispatcher) get an explicit, observable signal.
   */
  async startAgentProcess(
    prompt: string,
    description: string,
    cwd: string,
    model?: string,
  ): Promise<DetachedProcessExecution>;
  async startAgentProcess(options: StartAgentProcessOptions): Promise<DetachedProcessExecution>;
  async startAgentProcess(
    promptOrOptions: string | StartAgentProcessOptions,
    description?: string,
    cwd?: string,
    model?: string,
  ): Promise<DetachedProcessExecution> {
    this.assertOpen();
    const opts: StartAgentProcessOptions =
      typeof promptOrOptions === "string"
        ? { prompt: promptOrOptions, description: description!, cwd: cwd!, model }
        : promptOrOptions;

    // No concrete command yet (swarm dispatch is Phase D). Don't spawn — but
    // don't go silently pending either: register an explicit failed record.
    if (opts.command == null && opts.argv == null) {
      const id = opts.id ?? `task_${++this.idCounter}`;
      if (this.executions.has(id)) throw new Error(`Execution already exists: ${id}`);
      const outputFile = join(this.tasksDir, `${id}.log`);
      this.ensureTasksDir();
      const message =
        "Agent task requires argv or command to spawn a subprocess " +
        "(swarm dispatch is not wired yet — Phase D).\n";
      writeFileSync(outputFile, message);
      const task: DetachedProcessExecution = {
        id,
        backend: "detached_process",
        type: opts.type ?? "agent",
        status: "failed",
        description: opts.description,
        cwd: opts.cwd,
        sessionId: opts.sessionId,
        prompt: opts.prompt,
        outputFile,
        createdAt: Date.now(),
        finishedAt: Date.now(),
        metadata: { needs_argv: "1", status_note: "Missing argv/command for agent task" },
      };
      this.executions.set(id, task);
      this.notifyExecutionEvent(task, "created");
      await this.notifyCompletion(task);
      return task;
    }

    const task = await this.startShellExecution({
      command: opts.command,
      argv: opts.argv,
      description: opts.description,
      cwd: opts.cwd,
      sessionId: opts.sessionId,
      type: opts.type ?? "agent",
      env: opts.env,
      settings: opts.settings,
      policy: opts.policy,
    });
    task.prompt = opts.prompt;
    // Forward the prompt to the freshly spawned agent over stdin.
    await this.writeInput(task.id, opts.prompt);
    return task;
  }

  // ── queries ─────────────────────────────────────────────

  getExecution(executionId: string): DetachedProcessExecution | undefined {
    return this.executions.get(executionId);
  }

  listExecutions(status?: string): DetachedProcessExecution[] {
    const all = [...this.executions.values()].sort((a, b) => b.createdAt - a.createdAt);
    if (status) return all.filter((t) => t.status === status);
    return all;
  }

  /** Return the tail of a task's output log. */
  readOutput(executionId: string, maxBytes = MAX_OUTPUT_BYTES): string {
    const task = this.executions.get(executionId);
    if (!task) throw new Error(`Execution not found: ${executionId}`);
    let content = "";
    if (task.outputFile && existsSync(task.outputFile)) {
      content = readFileSync(task.outputFile, "utf-8");
    }
    if (content.length > maxBytes) content = content.slice(-maxBytes);
    return content || "(no output)";
  }

  // ── stdin ───────────────────────────────────────────────

  /**
   * Write one frame to a task's stdin. Plain text is sent line-framed; payloads
   * that contain embedded newlines are wrapped as a single JSON `{text}` line so
   * a readline-based worker protocol can consume them atomically.
   */
  async writeInput(executionId: string, data: string): Promise<void> {
    const task = this.executions.get(executionId);
    if (!task) throw new Error(`Execution not found: ${executionId}`);
    const payload = encodeWorkerPayload(data);

    // Serialize writes per task so frames never interleave.
    const prev = this.writeChains.get(executionId) ?? Promise.resolve();
    const next = prev.then(() => this.doWrite(task, payload));
    this.writeChains.set(
      executionId,
      next.catch(() => {}),
    );
    return next;
  }

  private async doWrite(task: DetachedProcessExecution, payload: string): Promise<void> {
    const state = this.states.get(task.id);
    if (task.status !== "running" || !state?.child.stdin || state.child.stdin.destroyed || state.child.exitCode !== null) throw new Error(`Task ${task.id} does not accept input`);
    await writeToStdin(state.child.stdin, payload);
  }

  // ── stop / shutdown ─────────────────────────────────────

  /** Terminate a running process: graceful signal, then forced tree cleanup. */
  async stopExecution(executionId: string): Promise<DetachedProcessExecution> {
    const entry = this.shellStartPromises.get(executionId);
    if (entry) {
      entry.stopRequested = true;
      if (entry.stopPromise) return entry.stopPromise;
      entry.stopPromise = (async () => { await entry.promise.catch(() => {}); return this.stopStartedExecution(executionId); })();
      return entry.stopPromise;
    }
    return this.stopStartedExecution(executionId);
  }

  private async stopStartedExecution(executionId: string): Promise<DetachedProcessExecution> {
    const task = this.executions.get(executionId);
    if (!task) throw new Error(`Execution not found: ${executionId}`);
    const state = this.states.get(executionId);
    if (!state && isTerminal(task.status)) return task;
    task.status = "stopping";
    this.notifyExecutionEvent(task, "updated");
    if (state?.stopWork) return state.stopWork;
    const stopping = (async () => {
      if (state) await this.terminateState(state);
      await this.releaseAdmission(executionId);
      this.states.delete(executionId);
      task.status = "stopped"; task.finishedAt = Date.now();
      await this.saveProjection(task); await this.notifyCompletion(task);
      return task;
    })();
    if (state) state.stopWork = stopping;
    return stopping;
  }

  /** Register a completion listener; returns an unregister callback. */
  registerCompletionListener(listener: ProcessCompletionListener): () => void {
    const id = `listener_${Math.random().toString(36).slice(2)}_${Date.now()}`;
    this.completionListeners.set(id, listener);
    return () => {
      this.completionListeners.delete(id);
    };
  }

  /**
   * Subscribe to task lifecycle events (`created` / `updated` / `completed`),
   * the symmetric counterpart to {@link registerCompletionListener}. Returns an
   * unregister callback. Listeners receive an immutable snapshot; a throwing
   * listener is isolated from the others.
   */
  registerExecutionListener(listener: ProcessExecutionListener): () => void {
    const id = `tasklistener_${Math.random().toString(36).slice(2)}_${Date.now()}`;
    this.executionListeners.set(id, listener);
    return () => {
      this.executionListeners.delete(id);
    };
  }

  /**
   * Block until a task reaches a terminal state, then return its final status
   * and output tail.
   *
   * - Already terminal (completed/failed/stopped) → resolves immediately.
   * - Otherwise registers a one-shot completion listener scoped to `taskId` and
   *   resolves when that task completes (the listener unregisters itself).
   * - With `timeoutMs`, a timeout resolves `{ timedOut: true }` carrying the
   *   current status/output instead of rejecting; the timer and listener are
   *   both cleaned up to avoid leaks.
   * - Unknown `taskId` → throws.
   */
  awaitExecution(executionId: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<AwaitExecutionResult> {
    const task = this.executions.get(executionId);
    if (!task) throw new Error(`Execution not found: ${executionId}`);

    if (isTerminal(task.status)) {
      return Promise.resolve().then(() => ({
        status: task.status,
        output: this.readOutput(executionId),
        exitCode: task.exitCode,
      }));
    }

    return new Promise<AwaitExecutionResult>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      // Forward-declared so cleanup can reference the unregister handle even
      // though it is assigned just below.
      let unregister: () => void = () => {};

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        unregister();
        opts?.signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => { if (settled) return; settled = true; cleanup(); reject(opts?.signal?.reason ?? new Error("Execution wait aborted")); };
      const finish = (status: AwaitExecutionResult["status"], exitCode?: number, timedOut = false) => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          resolve({ status, output: this.readOutput(executionId), exitCode, ...(timedOut ? { timedOut: true } : {}) });
        } catch (error) {
          reject(error);
        }
      };

      unregister = this.registerCompletionListener((finished) => {
        if (finished.id === executionId) finish(finished.status, finished.exitCode);
      });

      if (opts?.signal?.aborted) { onAbort(); return; }
      opts?.signal?.addEventListener("abort", onAbort, { once: true });

      // Late-binding guard: if the task became terminal between the snapshot
      // above and the listener registration, resolve from current state.
      const now = this.executions.get(executionId);
      if (now && isTerminal(now.status) && !settled) {
        finish(now.status, now.exitCode);
        return;
      }

      if (opts?.timeoutMs != null) {
        timer = setTimeout(() => {
          const current = this.executions.get(executionId);
          finish(current?.status ?? "running", current?.exitCode, true);
        }, opts.timeoutMs);
        // Don't let a pending await timer keep the process alive on its own.
        if (typeof timer.unref === "function") timer.unref();
      }
    });
  }

  /** Best-effort synchronous cleanup of all tracked subprocesses. */
  close(): void {
    this.closing = true;
    for (const [id, state] of this.states) {
      this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
      try {
        state.child.stdin?.end();
      } catch {
        /* ignore */
      }
      try {
        killProcessTree(state.child);
      } catch {
        /* ignore */
      }
    }
    this.states.clear();
  }

  /** Async graceful shutdown: SIGTERM all, await exit (KILL on timeout). */
  aclose(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = Promise.resolve().then(async () => {
      // An acquired environment may still be creating a process when shutdown starts.
      for (const entry of this.shellStartPromises.values()) entry.stopRequested = true;
      await Promise.allSettled([...this.shellStartPromises.values()].map(entry => entry.promise));
      await Promise.allSettled([...this.starts]);
      const ids = [...this.states.keys()];
      const settled = await Promise.allSettled(ids.map(id => this.stopStartedExecution(id)));
      await Promise.allSettled([...this.writeChains.values()]);
      for (const id of this.shellStartPromises.keys()) await this.releaseAdmission(id);
      const failures = settled.flatMap(result => result.status === "rejected" ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures, "Failed to close detached processes");
      this.completionListeners.clear();
      this.executionListeners.clear();
    });
    return this.closePromise;
  }

  // ── internals ───────────────────────────────────────────

  private ensureTasksDir(): void {
    if (!existsSync(this.tasksDir)) {
      mkdirSync(this.tasksDir, { recursive: true });
    }
  }

  private assertOpen(): void {
    if (this.closing) throw new Error("Detached process supervisor is closed");
  }

  private async terminateState(state: RunState): Promise<void> {
    await terminateProcess(state.child, STOP_GRACE_MS);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([state.closed, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Process output drain could not be confirmed")), STOP_GRACE_MS);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  private startProcess(taskId: string, launch: StartShellExecutionOptions): Promise<RunState> {
    this.assertOpen();
    const starting = this.spawnProcess(taskId, launch);
    this.starts.add(starting);
    void starting.finally(() => this.starts.delete(starting)).catch(() => {});
    return starting;
  }

  private async spawnProcess(taskId: string, launch: StartShellExecutionOptions): Promise<RunState> {
    const task = this.executions.get(taskId)!;
    if (task.command == null && task.argv == null) {
      throw new Error(`Task ${taskId} does not have a command or argv to run`);
    }
    const generation = (this.generations.get(taskId) ?? 0) + 1;
    this.generations.set(taskId, generation);

    // On POSIX, run each task in its own process group (detached) so that, on
    // stop, we can signal the whole tree (the shell plus any grandchildren it
    // spawned) via `process.kill(-pid)`. Without this, a `shell: true` task's
    // grandchildren survive a `child.kill()` and leak. Windows uses
    // `taskkill /T` instead (see killProcessTree).
    const detached = process.platform !== "win32";

    let child: ChildProcess;
    const cwd = launch.executionCwd ?? task.cwd;
    const approvedCwd = cwd === launch.approvedExecutionCwd ? cwd : undefined;
    const environmentExecutor = launch.processExecutor;
    if (environmentExecutor && task.argv != null) {
      child = adaptEnvironmentProcess(await environmentExecutor.execProcess(task.argv, {
        cwd,
        env: task.env,
        owner: { kind: task.type === "agent" ? "agent" : "background", id: task.id },
      }));
    } else if (environmentExecutor) {
      child = adaptEnvironmentProcess(await environmentExecutor.execShell(task.command!, {
        cwd,
        ...(approvedCwd ? { approvedExecutionCwd: approvedCwd } : {}),
        env: task.env,
        owner: { kind: task.type === "agent" ? "agent" : "background", id: task.id },
      }));
    } else if (task.argv != null) {
      child = await createProcess(task.argv, {
        cwd,
        workspaceRoot: task.cwd,
        sessionId: task.sessionId,
        settings: this.taskSettings.get(taskId),
        policy: this.taskPolicies.get(taskId),
        env: task.env,
        owner: {
          kind: task.type === "agent" ? "agent" : "background",
          id: task.id,
        },
        detached,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } else {
      child = await createShellProcess(task.command!, {
        cwd,
        workspaceRoot: task.cwd,
        sessionId: task.sessionId,
        settings: launch.settings && settingsForExecutionDirectory(launch.settings, approvedCwd),
        policy: this.taskPolicies.get(taskId),
        env: task.env,
        owner: {
          kind: task.type === "agent" ? "agent" : "background",
          id: task.id,
        },
        detached,
        hostShell: "system",
        stdio: ["pipe", "pipe", "pipe"],
      });
    }

    const append = (chunk: Buffer | string) => {
      try {
        if (task.outputFile) {
          const { discardedBytes } = appendBoundedOutput(task.outputFile, chunk);
          if (discardedBytes > 0) {
            const previous = Number(task.metadata.outputDiscardedBytes ?? "0");
            task.metadata.outputDiscardedBytes = String(previous + discardedBytes);
            if (previous === 0) this.notifyExecutionEvent(task, "updated");
          }
        }
      } catch {
        if (task.metadata.outputWriteFailed !== "1") {
          task.metadata.outputWriteFailed = "1";
          this.notifyExecutionEvent(task, "updated");
        }
      }
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);

    let finishClose!: () => void;
    const closed = new Promise<void>(resolve => { finishClose = resolve; });
    const state: RunState = { child, generation, closed };
    this.states.set(taskId, state);

    // `exit` can fire before stdout/stderr have drained. `close` fires only
    // after the process has ended and its stdio streams are closed, so readers
    // cannot observe a terminal task before its final output is persisted.
    let spawnFailed = false;
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      finishClose();
      void this.handleExit(taskId, generation, spawnFailed ? undefined : code, signal);
    };
    child.on("close", onClose);
    child.on("error", (err) => {
      spawnFailed = true;
      append(`[spawn error] ${(err as Error).message}\n`);
    });

    if (this.closing) {
      await this.terminateState(state);
      this.states.delete(taskId);
      throw new Error("Detached process supervisor closed during process creation");
    }
    return state;
  }

  private async handleExit(
    taskId: string,
    generation: number,
    code: number | null | undefined,
    _signal: NodeJS.Signals | null,
  ): Promise<void> {
    // Stale watcher (task was restarted or explicitly stopped).
    if (this.generations.get(taskId) !== generation) return;
    const task = this.executions.get(taskId);
    if (!task) return;

    const exitCode = code ?? 1;

    const state = this.states.get(taskId);
    if (state?.stopWork) {
      try { await state.stopWork; return; } catch { /* actual close still confirms this execution ended */ }
    }
    await this.releaseAdmission(taskId);
    task.exitCode = exitCode;
    task.processExitCode = code;
    task.status = task.status === "stopping" ? "stopped" : exitCode === 0 ? "completed" : "failed";
    task.finishedAt = Date.now();
    this.states.delete(taskId);
    await this.saveProjection(task);
    await this.notifyCompletion(task);
  }

  private async notifyCompletion(task: DetachedProcessExecution): Promise<void> {
    const settled = [...this.shellStartPromises.keys()].filter(id => {
      const execution = this.executions.get(id); return execution && isTerminal(execution.status);
    });
    const cutoff = Date.now() - 10 * 60_000;
    for (const id of settled) if ((this.executions.get(id)?.finishedAt ?? Infinity) < cutoff) this.shellStartPromises.delete(id);
    for (const id of settled.slice(0, Math.max(0, settled.length - 1_000))) this.shellStartPromises.delete(id);
    const snapshot: DetachedProcessExecution = { ...task, metadata: { ...task.metadata } };
    for (const listener of [...this.completionListeners.values()]) {
      try {
        await listener(snapshot);
      } catch {
        /* a failing listener must not break others */
      }
    }
    // Terminal state is also a lifecycle event: drive the (symmetric) task
    // listeners from the same chokepoint so the two notification paths can
    // never diverge. Reuse the same immutable snapshot.
    this.notifyExecutionEvent(snapshot, "completed");
  }

  /**
   * Fan a lifecycle event out to every registered process-execution listener using an
   * immutable snapshot. A throwing listener is isolated and never blocks the
   * others. Synchronous on purpose so `created` fires before the caller of a
   * create method observes the returned task.
   */
  private notifyExecutionEvent(task: DetachedProcessExecution, event: ExecutionEvent): void {
    const snapshot: DetachedProcessExecution = { ...task, metadata: { ...task.metadata } };
    for (const listener of [...this.executionListeners.values()]) {
      try {
        const r = listener(snapshot, event);
        // A listener may be async; swallow its rejection so it can't surface as
        // an unhandled rejection and so one slow/failing listener can't break
        // the others.
        if (r && typeof (r as Promise<void>).then === "function") {
          (r as Promise<void>).catch(() => {});
        }
      } catch {
        /* a failing listener must not break others */
      }
    }
  }
}
