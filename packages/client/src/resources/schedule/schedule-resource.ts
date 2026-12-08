import type {
  CreateScheduledTaskInput, ScheduledActivityUpdate, ScheduledRunRecord, ScheduledRunRequestAccepted, ScheduledRunRequestResult,
  ScheduledTaskCreateRequest, ScheduledTaskCreateRequestResult, ScheduledTaskRecord, ScheduledTaskStatusSummary, UpdateScheduledTaskRequest,
} from "@vykor/protocol";
import { VykorApiError, type HttpTransport } from "../../transport/http-transport.js";
import type { SseTransport } from "../../transport/sse-transport.js";

type RequestOptions = { signal?: AbortSignal };
export type PreparedScheduleRun = { taskId: string; recovery: string };

export class ScheduleResource {
  constructor(
    private readonly transport: HttpTransport,
    private readonly getLibrary: (options: RequestOptions) => Promise<string>,
    private readonly sse: SseTransport,
  ) {}

  getStatus(options: RequestOptions = {}): Promise<ScheduledTaskStatusSummary> {
    return this.transport.request<ScheduledTaskStatusSummary>("/schedules/status", { signal: options.signal });
  }

  /** Replays permitted notification transitions after resume, then sends a fresh baseline and live changes. */
  async *activity(options: RequestOptions & { resume?: string } = {}): AsyncIterable<ScheduledActivityUpdate> {
    const libraryID = await this.getLibrary(options);
    let cursor = -1;
    let generation: string | undefined;
    for await (const update of this.sse.stream<ScheduledActivityUpdate>(
      this.transport.resolveUrl("/schedules/activity"),
      { signal: options.signal, lastEventId: options.resume, reconnect: true, idleTimeoutMs: 35_000 },
    )) {
      options.signal?.throwIfAborted();
      if (!update || update.libraryID !== libraryID || !Number.isSafeInteger(update.cursor) ||
        update.cursor < 0 || !Array.isArray(update.runs) ||
        (update.delivery !== "baseline" && update.delivery !== "live" && update.delivery !== "catchup") ||
        (cursor < 0 && update.delivery === "live"))
        throw new VykorApiError("定时任务活动连接已变化。", 409, null);
      if (generation !== update.generation) {
        cursor = -1;
        generation = update.generation;
      }
      if (update.delivery === "baseline" && update.cursor < cursor)
        throw new VykorApiError("定时任务活动基线落后于已核实的进度。", 409, null);
      if (update.delivery === "live" && update.cursor <= cursor) continue;
      cursor = update.cursor;
      yield update;
    }
  }

  async list(
    { status }: { status?: ScheduledTaskRecord["status"] } = {},
    options: RequestOptions = {},
  ): Promise<ScheduledTaskRecord[]> {
    const { tasks } = await this.transport.request<{ tasks: ScheduledTaskRecord[] }>(
      "/schedules/tasks", { signal: options.signal, query: { status } },
    );
    return tasks;
  }

  async listRuns(
    { taskId, unread, limit }: { taskId?: string; unread?: boolean; limit?: number } = {},
    options: RequestOptions = {},
  ): Promise<ScheduledRunRecord[]> {
    const { runs } = await this.transport.request<{ runs: ScheduledRunRecord[] }>(
      "/schedules/runs",
      { signal: options.signal, query: { taskId, unread: unread === undefined ? undefined : String(unread), limit } },
    );
    return runs;
  }

  async setRunUnread(
    { runId, unread }: { runId: string; unread: boolean },
    options: RequestOptions = {},
  ): Promise<ScheduledRunRecord> {
    const { run } = await this.transport.request<{ run: ScheduledRunRecord }>(
      `/schedules/runs/${encodeURIComponent(runId)}/read`,
      { method: "PATCH", body: { unread }, signal: options.signal },
    );
    return run;
  }

  async create(
    input: CreateScheduledTaskInput,
    { signal, creation }: RequestOptions & { creation?: ScheduledTaskCreateRequest } = {},
  ): Promise<ScheduledTaskRecord> {
    const { task } = await this.transport.request<{ task: ScheduledTaskRecord }>(
      creation ? taskCreationPath(creation.requestId) : "/schedules/tasks",
      { method: "POST", body: creation ? { ...input, libraryID: creation.libraryID } : input, signal },
    );
    if (creation && (typeof task?.id !== "string" || !task.id))
      throw new Error("Invalid scheduled task creation result");
    return task;
  }

  async reconcileCreate(
    { libraryID, requestId }: ScheduledTaskCreateRequest,
    { signal }: RequestOptions = {},
  ): Promise<ScheduledTaskCreateRequestResult> {
    const receipt = await this.transport.request<ScheduledTaskCreateRequestResult>(
      taskCreationPath(requestId), { query: { libraryID }, signal },
    );
    if (receipt?.status === "not_received") return receipt;
    if (receipt?.status === "accepted" &&
      (receipt.task === undefined || (typeof receipt.task?.id === "string" && receipt.task.id)))
      return receipt;
    throw new Error("Invalid scheduled task creation receipt");
  }

  async update(
    { taskId, ...body }: UpdateScheduledTaskRequest & { taskId: string },
    options: RequestOptions = {},
  ): Promise<ScheduledTaskRecord> {
    const { task } = await this.transport.request<{ task: ScheduledTaskRecord }>(
      taskPath(taskId), { method: "PATCH", body, signal: options.signal },
    );
    return task;
  }

  async remove({ taskId }: { taskId: string }, options: RequestOptions = {}): Promise<void> {
    await this.transport.request<{ removed: true }>(
      taskPath(taskId), { method: "DELETE", signal: options.signal },
    );
  }

  /** Capture the original task, library and request identity before dispatch. */
  async prepareRun(
    { taskId }: { taskId: string },
    options: RequestOptions = {},
  ): Promise<PreparedScheduleRun> {
    if (!taskId) throw new Error("Scheduled task ID is required");
    const libraryID = await this.getLibrary(options);
    options.signal?.throwIfAborted();
    const requestId = globalThis.crypto.randomUUID();
    return { taskId, recovery: JSON.stringify([1, taskId, libraryID, requestId]) };
  }

  async trigger(input: PreparedScheduleRun, options: RequestOptions = {}): Promise<ScheduledRunRequestAccepted> {
    const { taskId, libraryID, requestId } = readRunRecovery(input);
    const receipt = await this.transport.request<ScheduledRunRequestResult>(
      `${taskPath(taskId)}/run`,
      { method: "POST", body: { libraryID, requestId }, signal: options.signal },
    );
    return acceptedRun(receipt, taskId);
  }

  async reconcileRun(input: PreparedScheduleRun, options: RequestOptions = {}): Promise<ScheduledRunRequestResult> {
    const { taskId, libraryID, requestId } = readRunRecovery(input);
    const receipt = await this.transport.request<ScheduledRunRequestResult>(
      `${taskPath(taskId)}/run-requests/${encodeURIComponent(requestId)}`,
      { query: { libraryID }, signal: options.signal },
    );
    return receipt?.status === "not_received" ? receipt : acceptedRun(receipt, taskId);
  }
}

function taskPath(taskId: string): string {
  return `/schedules/tasks/${encodeURIComponent(taskId)}`;
}

function taskCreationPath(requestId: string): string {
  return `/schedules/task-requests/${encodeURIComponent(requestId)}`;
}

function readRunRecovery({ taskId, recovery }: PreparedScheduleRun): {
  taskId: string; libraryID: string; requestId: string;
} {
  let data: unknown;
  try {
    data = JSON.parse(recovery);
  } catch {
    throw new Error("Invalid scheduled run recovery record");
  }
  if (!Array.isArray(data) || data.length !== 4 || data[0] !== 1 ||
    typeof data[1] !== "string" || !data[1] || data[1] !== taskId ||
    typeof data[2] !== "string" || !data[2] || typeof data[3] !== "string" || !data[3]
  ) {
    throw new Error("Invalid scheduled run recovery record");
  }
  return { taskId, libraryID: data[2], requestId: data[3] };
}

function acceptedRun(receipt: ScheduledRunRequestResult, taskId: string): ScheduledRunRequestAccepted {
  if (receipt?.status !== "accepted" || typeof receipt.runId !== "string" || !receipt.runId ||
    (receipt.run !== undefined && (receipt.run?.id !== receipt.runId || receipt.run.taskId !== taskId))
  ) {
    throw new Error("Invalid scheduled run acceptance");
  }
  return receipt;
}
