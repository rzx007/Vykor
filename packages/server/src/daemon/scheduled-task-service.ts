import {
  computeNextScheduledTime,
  ScheduleConflictError,
  validateScheduledRecurrence,
} from "@vykor/services";
import type { CreateScheduledRunInput, ScheduledRunTarget, ScheduledTaskCreationIdentity, ScheduledTaskCreationReceipt, UpdateScheduledRunInput, CreateScheduledTaskInput as CreateScheduledTaskCommand, UpdateScheduledTaskInput as UpdateScheduledTaskCommand } from "@vykor/services";
import type { CreateScheduledTaskInput, UpdateScheduledTaskInput } from "../application/schedule/inputs.js";
import type { ScheduledRunRecord, ScheduledRunRequestAccepted, ScheduledRunRequestResult, ScheduledTaskRecord, ScheduledTaskStatusSummary } from "@vykor/domain-contracts/schedules";
import { ApplicationError } from "../shared/application-error.js";

const MAX_TIMER_DELAY_MS = 2_147_000_000;
const DAEMON_RESTART_REASON =
  "Daemon restarted while the scheduled task was running";

export interface ScheduledTaskExecutionResult {
  runId: string;
  summary: string;
}

export interface ScheduleOperations {
  createTask(input: CreateScheduledTaskCommand): ScheduledTaskRecord;
  getTaskCreationRequest(requestId: string): ScheduledTaskCreationReceipt | undefined;
  createTaskForRequest(input: CreateScheduledTaskCommand, request: ScheduledTaskCreationIdentity):
    { created: true; receipt: Required<ScheduledTaskCreationReceipt> } | { created: false; receipt: ScheduledTaskCreationReceipt };
  getTask(id: string): ScheduledTaskRecord | undefined;
  listTasks(options?: { status?: ScheduledTaskRecord["status"] }): ScheduledTaskRecord[];
  updateTask(id: string, patch: UpdateScheduledTaskCommand, expectedUpdatedAt?: number): ScheduledTaskRecord;
  deleteTask(id: string): boolean;
  createRun(input: CreateScheduledRunInput): ScheduledRunRecord;
  getManualRunRequest(taskId: string, requestId: string): ScheduledRunRequestAccepted | undefined;
  createManualRunRequest(taskId: string, requestId: string, scheduledFor: number, originalTarget?: ScheduledRunTarget):
    { created: true; run: ScheduledRunRecord } | { created: false; receipt: ScheduledRunRequestAccepted };
  getRun(id: string): ScheduledRunRecord | undefined;
  getRunTarget?(id: string): ScheduledRunTarget | undefined;
  listRuns(options?: { taskId?: string; unread?: boolean; limit?: number; includes?: (run: ScheduledRunRecord) => boolean }): ScheduledRunRecord[];
  listActivityRuns(): ScheduledRunRecord[];
  updateRun(id: string, patch: UpdateScheduledRunInput): ScheduledRunRecord;
  linkRunSession(id: string, sessionId: string): ScheduledRunRecord;
  interruptActiveRuns(reason: string): number;
}

export interface ScheduledTaskServiceOptions {
  schedules: ScheduleOperations;
  deferStart?: boolean;
  latestEventSeq?: () => number;
  onDurableEvent?: (previousEventSeq: number) => void;
  resolveRunTarget?: (task: ScheduledTaskRecord) => ScheduledRunTarget;
  execute(
    task: ScheduledTaskRecord,
    run: ScheduledRunRecord,
    onSessionReady: (sessionId: string) => void,
  ): Promise<ScheduledTaskExecutionResult>;
}

type ScheduledDispatchCheck = (task: ScheduledTaskRecord) => Promise<boolean>;

export class ScheduledTaskService {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly active = new Map<string, Promise<ScheduledRunRecord>>();
  private readonly dispatches = new Set<Promise<unknown>>();
  private closing?: Promise<void>;
  private started: boolean;

  constructor(private readonly options: ScheduledTaskServiceOptions) {
    this.started = !options.deferStart;
    this.commitScheduleChange(() => options.schedules.interruptActiveRuns(DAEMON_RESTART_REASON));
    for (const task of options.schedules.listTasks()) {
      const missedRun =
        task.status === "active" &&
        task.missedRunPolicy === "run_once" &&
        task.nextRunAt !== undefined &&
        task.nextRunAt <= Date.now();
      const restored = missedRun
        ? options.schedules.updateTask(task.id, { nextRunAt: Date.now() })
        : task.status === "active"
          ? this.recomputeNext(task)
          : task;
      this.install(restored);
    }
  }

  start(): void {
    if (this.started || this.closing) return;
    this.started = true;
    for (const task of this.options.schedules.listTasks()) this.install(task);
  }

  status(scope?: { allowsTask: (task: ScheduledTaskRecord) => boolean; allowsRun: (run: ScheduledRunRecord) => boolean }): ScheduledTaskStatusSummary {
    const tasks = scope ? this.listTasks().filter(scope.allowsTask) : this.listTasks();
    const executing = scope ? new Set(this.listActivityRuns()
      .filter(run => (run.status === "queued" || run.status === "running") &&
        this.active.has(run.taskId) && scope.allowsRun(run))
      .map(run => run.taskId)).size : this.active.size;
    return {
      running: true,
      tasks: tasks.length,
      active: tasks.filter((task) => task.status === "active").length,
      paused: tasks.filter((task) => task.status === "paused").length,
      executing,
      unread: this.options.schedules.listRuns({ unread: true, limit: 500, ...(scope && { includes: scope.allowsRun }) })
        .length,
    };
  }

  listTasks(
    options: { status?: ScheduledTaskRecord["status"] } = {},
  ): ScheduledTaskRecord[] {
    return this.options.schedules.listTasks(options);
  }

  getTask(id: string): ScheduledTaskRecord {
    const task = this.options.schedules.getTask(id);
    if (!task) throw new Error(`Scheduled task not found: ${id}`);
    return task;
  }

  listRuns(
    options: Parameters<ScheduleOperations["listRuns"]>[0] = {},
  ): ScheduledRunRecord[] {
    return this.options.schedules.listRuns(options);
  }

  getRun(id: string): ScheduledRunRecord {
    const run = this.options.schedules.getRun(id);
    if (!run) throw new Error(`Scheduled run not found: ${id}`);
    return run;
  }

  getRunTarget(id: string): ScheduledRunTarget | undefined {
    return this.options.schedules.getRunTarget?.(id);
  }

  listActivityRuns(): ScheduledRunRecord[] {
    return this.options.schedules.listActivityRuns();
  }

  createTask(input: CreateScheduledTaskInput): ScheduledTaskRecord {
    const task = this.options.schedules.createTask(this.taskCommand(input));
    this.install(task);
    return task;
  }

  getTaskCreationRequest(requestId: string) {
    return this.options.schedules.getTaskCreationRequest(requestId);
  }

  createTaskForRequest(input: CreateScheduledTaskInput, request: ScheduledTaskCreationIdentity) {
    const prior = this.getTaskCreationRequest(request.requestId);
    if (prior) return prior;
    let command: CreateScheduledTaskCommand;
    try { command = this.taskCommand(input); }
    catch (error) { throw new ApplicationError(400, error instanceof Error ? error.message : String(error)); }
    const result = this.options.schedules.createTaskForRequest(command, request);
    if (result.created) this.install(result.receipt.task);
    return result.receipt;
  }

  private taskCommand(input: CreateScheduledTaskInput): CreateScheduledTaskCommand {
    this.assertAvailable();
    this.validateInput(input);
    const timestamp = Date.now();
    const nextRunAt =
      input.status === "paused" || input.status === "completed"
        ? undefined
        : computeNextScheduledTime(
            { format: input.recurrenceFormat, value: input.recurrence },
            {
              after: new Date(timestamp),
              anchor: new Date(timestamp),
              timezone: input.timezone,
            },
          );
    return { ...input, nextRunAt };
  }

  updateTask(id: string, patch: UpdateScheduledTaskInput, expectedUpdatedAt?: number): ScheduledTaskRecord {
    this.assertAvailable();
    const current = this.getTask(id);
    if (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt) {
      throw new ScheduleConflictError("Scheduled task changed since it was read");
    }
    const candidate = { ...current, ...patch } as ScheduledTaskRecord;
    const scheduleChanged =
      patch.recurrence !== undefined ||
      patch.recurrenceFormat !== undefined ||
      patch.timezone !== undefined ||
      patch.status !== undefined;
    this.validateInput(candidate, {
      validateFutureSchedule: scheduleChanged && candidate.status === "active",
    });
    const nextRunAt =
      candidate.status === "active"
        ? scheduleChanged
          ? computeNextScheduledTime(
              {
                format: candidate.recurrenceFormat,
                value: candidate.recurrence,
              },
              {
                after: new Date(),
                anchor: new Date(candidate.createdAt),
                timezone: candidate.timezone,
              },
            )
          : current.nextRunAt
        : null;
    const task = this.options.schedules.updateTask(id, {
      ...patch,
      ...(scheduleChanged ? { nextRunAt } : {}),
    }, expectedUpdatedAt);
    this.install(task);
    return task;
  }

  removeTask(id: string): void {
    this.assertAvailable();
    if (this.active.has(id))
      throw new Error(`Scheduled task is running: ${id}`);
    this.clearTimer(id);
    if (!this.commitScheduleChange(() => this.options.schedules.deleteTask(id))) {
      throw new Error(`Scheduled task not found: ${id}`);
    }
  }

  async trigger(id: string): Promise<ScheduledRunRecord> {
    this.assertAvailable();
    const task = this.getTask(id);
    return this.trackDispatch(this.startRun(task, "manual", Date.now()));
  }

  requestRun(taskId: string, requestId: string, checkQueuedDispatch?: ScheduledDispatchCheck): ScheduledRunRequestAccepted {
    const existing = this.options.schedules.getManualRunRequest(taskId, requestId);
    if (existing) return existing;
    this.assertAvailable();
    const task = this.getTask(taskId);
    const scheduledFor = Date.now();
    const queued = this.active.has(taskId) && task.overlapPolicy === "queue";
    const target = !queued || checkQueuedDispatch ? this.options.resolveRunTarget?.(task) : undefined;
    const result = this.commitScheduleChange(() =>
      this.options.schedules.createManualRunRequest(taskId, requestId, scheduledFor, target));
    if (!result.created) return result.receipt;

    const { run } = result;
    const checkDispatch = checkQueuedDispatch && (async (latest: ScheduledTaskRecord) => {
      const latestTarget = this.options.resolveRunTarget?.(latest);
      return task.destination === latest.destination && task.sessionId === latest.sessionId &&
        task.projectPaths[0] === latest.projectPaths[0] &&
        JSON.stringify(target) === JSON.stringify(latestTarget) && await checkQueuedDispatch(latest);
    });
    const dispatch = this.startRun(task, "manual", scheduledFor, run, checkDispatch).catch(error => {
      const current = this.options.schedules.getManualRunRequest(taskId, requestId)?.run;
      if (current?.status === "queued" || current?.status === "running") {
        this.commitScheduleChange(() => this.options.schedules.updateRun(run.id, {
          status: "interrupted", error: String(error), unread: true, finishedAt: Date.now(),
        }));
      }
    }).catch(() => {
      // If storage is unavailable, startup will mark the remaining queued or running record interrupted.
    });
    void this.trackDispatch(dispatch);
    return { status: "accepted", runId: run.id, run };
  }

  getRunRequest(taskId: string, requestId: string): ScheduledRunRequestResult {
    return this.options.schedules.getManualRunRequest(taskId, requestId) ?? { status: "not_received" };
  }

  markRunRead(id: string, unread = false): ScheduledRunRecord {
    return this.commitScheduleChange(() => this.options.schedules.updateRun(id, { unread }));
  }

  private commitScheduleChange<T>(change: () => T): T {
    const previousSeq = this.options.latestEventSeq?.();
    const value = change();
    if (previousSeq !== undefined && this.options.latestEventSeq?.() !== previousSeq) {
      this.options.onDurableEvent?.(previousSeq);
    }
    return value;
  }

  shutdown(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = Promise.allSettled(this.dispatches).then(() => undefined);
    for (const id of this.timers.keys()) this.clearTimer(id);
    return this.closing;
  }

  private trackDispatch<T>(dispatch: Promise<T>): Promise<T> {
    const tracked = dispatch.finally(() => { this.dispatches.delete(tracked); });
    this.dispatches.add(tracked);
    return tracked;
  }

  private install(task: ScheduledTaskRecord): void {
    this.clearTimer(task.id);
    if (
      !this.started ||
      task.status !== "active" ||
      task.nextRunAt === undefined ||
      this.closing ||
      this.active.has(task.id)
    )
      return;
    const delay = Math.max(0, task.nextRunAt - Date.now());
    const timer = setTimeout(
      () => {
        this.timers.delete(task.id);
        const latest = this.options.schedules.getTask(task.id);
        if (!latest || latest.status !== "active" || latest.nextRunAt !== task.nextRunAt) {
          if (latest) this.install(latest);
          return;
        }
        if (Date.now() < latest.nextRunAt!) {
          this.install(latest);
          return;
        }
        void this.trackDispatch(this.startRun(latest, "scheduled", latest.nextRunAt!));
      },
      Math.min(delay, MAX_TIMER_DELAY_MS),
    );
    this.timers.set(task.id, timer);
  }

  private async startRun(
    task: ScheduledTaskRecord,
    cause: ScheduledRunRecord["cause"],
    scheduledFor: number,
    acceptedRun?: ScheduledRunRecord,
    checkQueuedDispatch?: ScheduledDispatchCheck,
  ): Promise<ScheduledRunRecord> {
    if (this.closing) {
      return this.skipRun(task, cause, scheduledFor, "Skipped because the scheduled task service is shutting down", acceptedRun);
    }
    const existing = this.active.get(task.id);
    if (existing) {
      if (task.overlapPolicy === "queue") {
        return await existing.then(async () => {
          const latest = this.options.schedules.getTask(task.id);
          if (!latest)
            throw new Error(`Scheduled task not found: ${task.id}`);
          if (this.closing || latest.status !== "active") {
            return this.skipRun(
              task,
              cause,
              scheduledFor,
              this.closing
                ? "Skipped because the scheduled task service is shutting down"
                : `Skipped because the scheduled task is ${latest.status}`,
              acceptedRun,
            );
          }
          if (checkQueuedDispatch && (!await checkQueuedDispatch(latest) ||
            this.options.schedules.getTask(task.id)?.updatedAt !== latest.updatedAt)) {
            return this.skipRun(task, cause, scheduledFor, "Skipped because the scheduled target could not be authorized", acceptedRun);
          }
          return this.startRun(latest, cause, scheduledFor, acceptedRun, checkQueuedDispatch);
        });
      }
      return this.skipRun(
        task,
        cause,
        scheduledFor,
        "Skipped because the previous scheduled run is still active",
        acceptedRun,
      );
    }
    const run = acceptedRun ?? this.commitScheduleChange(() => this.options.schedules.createRun({
      taskId: task.id,
      cause,
      scheduledFor,
      originalTarget: this.options.resolveRunTarget?.(task),
    }));
    const promise = this.executeRun(task, run);
    this.active.set(task.id, promise);
    try {
      return await promise;
    } finally {
      this.active.delete(task.id);
      const latest = this.options.schedules.getTask(task.id);
      if (latest) this.install(latest);
    }
  }

  private async executeRun(
    task: ScheduledTaskRecord,
    run: ScheduledRunRecord,
  ): Promise<ScheduledRunRecord> {
    this.commitScheduleChange(() => this.options.schedules.updateRun(run.id, {
      status: "running",
      startedAt: Date.now(),
      ...(this.options.resolveRunTarget && { originalTarget: this.options.resolveRunTarget(task) }),
    }));
    try {
      const result = await this.options.execute(task, run, (sessionId) => {
        this.commitScheduleChange(() => this.options.schedules.linkRunSession(run.id, sessionId));
      });
      const finished = this.commitScheduleChange(() => this.options.schedules.updateRun(run.id, {
        status: "succeeded",
        runId: result.runId,
        summary: result.summary,
        unread: true,
        finishedAt: Date.now(),
      }));
      this.finishTask(task.id, finished.finishedAt!, true);
      return finished;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = message.includes("requires user attention")
        ? "needs_attention"
        : "failed";
      const finished = this.commitScheduleChange(() => this.options.schedules.updateRun(run.id, {
        status,
        error: message,
        ...(status === "needs_attention" ? { attentionReason: message } : {}),
        unread: true,
        finishedAt: Date.now(),
      }));
      this.finishTask(task.id, finished.finishedAt!, false);
      return finished;
    }
  }

  private finishTask(
    taskId: string,
    finishedAt: number,
    succeeded: boolean,
  ): void {
    const latest = this.options.schedules.getTask(taskId);
    if (!latest) return;

    const runCount = latest.runCount + 1;
    if (latest.status === "paused" || latest.status === "completed") {
      this.options.schedules.updateTask(taskId, {
        runCount,
        lastRunAt: finishedAt,
        nextRunAt: null,
      });
      return;
    }

    let shouldComplete =
      latest.recurrenceFormat === "once" ||
      latest.stopPolicy?.runOnce ||
      (latest.stopPolicy?.stopWhenCompleted && succeeded) ||
      (latest.stopPolicy?.maxRuns !== undefined &&
        runCount >= latest.stopPolicy.maxRuns) ||
      (latest.stopPolicy?.expiresAt !== undefined &&
        finishedAt >= latest.stopPolicy.expiresAt);
    let nextRunAt: number | null = null;
    if (!shouldComplete) {
      try {
        nextRunAt = computeNextScheduledTime(
          { format: latest.recurrenceFormat, value: latest.recurrence },
          {
            after: new Date(finishedAt),
            anchor: new Date(latest.createdAt),
            timezone: latest.timezone,
          },
        );
      } catch {
        shouldComplete = true;
      }
    }
    this.options.schedules.updateTask(taskId, {
      runCount,
      lastRunAt: finishedAt,
      nextRunAt,
      ...(shouldComplete ? { status: "completed" } : {}),
    });
  }

  private recomputeNext(task: ScheduledTaskRecord): ScheduledTaskRecord {
    try {
      const nextRunAt = computeNextScheduledTime(
        { format: task.recurrenceFormat, value: task.recurrence },
        {
          after: new Date(),
          anchor: new Date(task.createdAt),
          timezone: task.timezone,
        },
      );
      return this.options.schedules.updateTask(task.id, { nextRunAt });
    } catch {
      return this.options.schedules.updateTask(task.id, {
        status: "completed",
        nextRunAt: null,
      });
    }
  }

  private skipRun(
    task: ScheduledTaskRecord,
    cause: ScheduledRunRecord["cause"],
    scheduledFor: number,
    summary: string,
    acceptedRun?: ScheduledRunRecord,
  ): ScheduledRunRecord {
    const skipped = acceptedRun ?? this.commitScheduleChange(() => this.options.schedules.createRun({
      taskId: task.id,
      cause,
      scheduledFor,
    }));
    return this.commitScheduleChange(() => this.options.schedules.updateRun(skipped.id, {
      status: "skipped",
      ...(this.options.resolveRunTarget && { originalTarget: this.options.resolveRunTarget(task) }),
      summary,
      unread: true,
      finishedAt: Date.now(),
    }));
  }

  private validateInput(
    input: CreateScheduledTaskInput | ScheduledTaskRecord,
    options: { validateFutureSchedule?: boolean } = {},
  ): void {
    if (!input.name.trim()) throw new Error("Scheduled task name is required");
    if (!input.prompt.trim())
      throw new Error("Scheduled task prompt is required");
    if (input.destination === "chat" && !input.sessionId) {
      throw new Error("A chat scheduled task requires sessionId");
    }
    if (
      input.executionMode === "worktree" &&
      input.destination !== "standalone"
    ) {
      throw new Error(
        "Worktree scheduled execution requires a standalone destination",
      );
    }
    if (
      input.executionMode === "worktree" &&
      (input.projectPaths?.length ?? 0) === 0
    ) {
      throw new Error(
        "Worktree scheduled execution requires at least one project path",
      );
    }
    if (
      input.destination === "chat" &&
      (Boolean(input.model?.trim()) ||
        Boolean(input.effort?.trim()) ||
        (input.permissionProfile !== undefined &&
          (input.permissionProfile.mode !== "workspace_write" ||
            input.permissionProfile.network !== undefined ||
            (input.permissionProfile.allowedTools?.length ?? 0) > 0 ||
            (input.permissionProfile.deniedTools?.length ?? 0) > 0)))
    ) {
      throw new Error(
        "Scheduled task runtime overrides require a standalone destination; chat tasks inherit their conversation runtime",
      );
    }
    if (
      input.permissionProfile &&
      !["read_only", "workspace_write", "full_access"].includes(
        input.permissionProfile.mode,
      )
    ) {
      throw new Error("Unknown scheduled task permission profile");
    }
    if (
      input.overlapPolicy &&
      !["skip", "queue"].includes(input.overlapPolicy)
    ) {
      throw new Error("Unknown scheduled task overlap policy");
    }
    if (
      input.missedRunPolicy &&
      !["skip", "run_once"].includes(input.missedRunPolicy)
    ) {
      throw new Error("Unknown scheduled task missed-run policy");
    }
    const shouldValidateFuture =
      options.validateFutureSchedule ??
      (input.status === "active" || input.status === undefined);
    if (shouldValidateFuture) {
      computeNextScheduledTime(
        { format: input.recurrenceFormat, value: input.recurrence },
        { after: new Date(), anchor: new Date(), timezone: input.timezone },
      );
    } else if (
      !validateScheduledRecurrence({
        format: input.recurrenceFormat,
        value: input.recurrence,
      })
    ) {
      throw new Error(`Invalid scheduled recurrence: ${input.recurrence}`);
    }
  }

  private clearTimer(id: string): void {
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer);
    this.timers.delete(id);
  }

  private assertAvailable(): void {
    if (this.closing)
      throw new Error("Scheduled task service is shutting down");
  }
}
