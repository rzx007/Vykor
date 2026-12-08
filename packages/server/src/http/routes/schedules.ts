import { createHash } from "node:crypto";
import { parseCreateScheduledTaskRequest, parseUpdateScheduledTaskRequest, ProtocolValidationError, stringifyCanonicalJson } from "@vykor/protocol";
import type { ActivityReminder, ScheduledActivityUpdate, ScheduledPermissionProfile, ScheduledRunRecord, ScheduledRunRequestResult, ScheduledTaskCreateRequestResult, ScheduledTaskRecord, SessionEventRecord } from "@vykor/protocol";
import { ScheduleConflictError, type ScheduledRunTarget, type ScheduledTaskCreationReceipt } from "@vykor/services";
import { Hono } from "hono";

import type { ScheduledTaskService } from "../../daemon/scheduled-task-service.js";
import { ApplicationError } from "../../shared/application-error.js";
import { SessionAccessDenied, type SessionAccess } from "../control/session-access.js";
import type { HttpEventHub } from "./events.js";
import {
  errorResponse,
  jsonResponse,
  protocolValidationErrorResponse,
  readJson,
  readLimit,
} from "../support.js";

export interface ScheduleRoutesContext {
  libraryId: string;
  scope?: ScheduleScope;
  admit?: (request: Request) => Response | undefined;
  schedules: Pick<
    ScheduledTaskService,
    | "createTask"
    | "createTaskForRequest"
    | "getTaskCreationRequest"
    | "getTask"
    | "getRun"
    | "getRunRequest"
    | "getRunTarget"
    | "listRuns"
    | "listTasks"
    | "markRunRead"
    | "removeTask"
    | "status"
    | "requestRun"
    | "updateTask"
  >;
}

export type ScheduleTarget =
  Pick<ScheduledTaskRecord, "destination" | "sessionId" | "createdFromSessionId"> & { projectPaths?: string[] };
interface ScopedSchedule {
  allowsTask(task: ScheduleTarget): boolean;
  allowsRunSession(sessionId: string): boolean;
  allowsRunTarget(target: ScheduledRunTarget): boolean;
  checkEffect(task: ScheduleTarget & { permissionProfile?: ScheduledPermissionProfile }): Promise<Response | undefined>;
}
export type ScheduleScope = (request: Request) => ScopedSchedule | undefined;

function scheduleError(error: unknown, fallbackStatus = 400): Response {
  if (error instanceof SessionAccessDenied) return error.response;
  if (error instanceof ProtocolValidationError || error instanceof SyntaxError) {
    return protocolValidationErrorResponse(error);
  }
  if (error instanceof ScheduleConflictError) return errorResponse(409, error.message);
  const message = error instanceof Error ? error.message : String(error);
  const status = message.includes("not found")
    ? 404
    : message.includes("running")
      ? 409
      : fallbackStatus;
  return errorResponse(status, message);
}

function scheduleRequestId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)) {
    throw new ProtocolValidationError("A valid requestId is required", "requestId");
  }
  return value;
}

export function createScheduleRoutes(context: ScheduleRoutesContext): Hono {
  const scopeFor = (request: Request) => context.scope?.(request);
  const requireAdmission = (request: Request): void => {
    const denied = context.admit?.(request);
    if (denied) throw new SessionAccessDenied(denied);
  };
  const getTask = (id: string, scope?: ScopedSchedule): ScheduledTaskRecord => {
    const task = context.schedules.getTask(id);
    if (scope && !scope.allowsTask(task))
      throw new SessionAccessDenied(errorResponse(404, `Scheduled task not found: ${id}`));
    return task;
  };
  const scopedRuns = (scope: ScopedSchedule) => {
    const ids = new Set(context.schedules.listTasks().filter(scope.allowsTask).map(task => task.id));
    return (run: ScheduledRunRecord) => ids.has(run.taskId) && visibleRun(run, scope, context.schedules);
  };
  const requireTarget = (scope: ScopedSchedule | undefined, target: ScheduleTarget): void => {
    if (scope && !scope.allowsTask(target))
      throw new SessionAccessDenied(errorResponse(403, "The Desktop credential does not allow this scheduled target"));
  };
  const requireEffect = async (scope: ScopedSchedule, target: Parameters<ScopedSchedule["checkEffect"]>[0]): Promise<void> => {
    const denied = await scope.checkEffect(target);
    if (denied) throw new SessionAccessDenied(denied);
    requireTarget(scope, target);
  };
  const requireVisibleReceipt = (scope: ScopedSchedule | undefined, receipt: ScheduledTaskCreationReceipt): void => {
    if (scope && receipt.task && !scope.allowsTask(receipt.task))
      throw new SessionAccessDenied(errorResponse(404, "Scheduled task request not found"));
  };
  const requireUnchanged = (task: ScheduledTaskRecord, scope: ScopedSchedule): void => {
    if (getTask(task.id, scope).updatedAt !== task.updatedAt)
      throw new ScheduleConflictError("Scheduled task changed since it was read");
  };
  const receiptFor = (scope: ScopedSchedule | undefined, result: ScheduledRunRequestResult): ScheduledRunRequestResult =>
    scope && result.status === "accepted" ? { status: "accepted", runId: result.runId } : result;
  const checkLibrary = (libraryID: unknown): Response | undefined => {
    if (typeof libraryID !== "string" || !libraryID) {
      throw new ProtocolValidationError("libraryID is required", "libraryID");
    }
    if (libraryID !== context.libraryId) {
      return jsonResponse({ code: "schedule_library_changed", error: "Schedule library has changed" }, 409);
    }
  };
  return new Hono()
    .get("/status", c => {
      const scope = scopeFor(c.req.raw);
      return jsonResponse(scope
        ? context.schedules.status({ allowsTask: scope.allowsTask, allowsRun: scopedRuns(scope) })
        : context.schedules.status());
    })
    .get("/tasks", (c) => {
      const status = c.req.query("status");
      if (status && !["active", "paused", "completed"].includes(status)) {
        return errorResponse(400, "Unknown scheduled task status");
      }
      const scope = scopeFor(c.req.raw);
      const tasks = context.schedules.listTasks(status ? { status: status as ScheduledTaskRecord["status"] } : {});
      return jsonResponse({ tasks: scope ? tasks.filter(scope.allowsTask) : tasks });
    })
    .post("/tasks", async (c) => {
      try {
        const input = parseCreateScheduledTaskRequest(await readJson(c));
        const scope = scopeFor(c.req.raw);
        requireTarget(scope, input);
        if (scope) await requireEffect(scope, input);
        requireAdmission(c.req.raw);
        return jsonResponse(
          {
            task: context.schedules.createTask(input),
          },
          201,
        );
      } catch (error) {
        return scheduleError(error);
      }
    })
    .get("/task-requests/:requestId", c => {
      try {
        const wrong = checkLibrary(c.req.query("libraryID"));
        if (wrong) return wrong;
        requireAdmission(c.req.raw);
        const receipt = context.schedules.getTaskCreationRequest(scheduleRequestId(c.req.param("requestId")));
        if (receipt) requireVisibleReceipt(scopeFor(c.req.raw), receipt);
        const result: ScheduledTaskCreateRequestResult = receipt
          ? { status: "accepted", ...(receipt.task && { task: receipt.task }) }
          : { status: "not_received" };
        return jsonResponse(result);
      } catch (error) {
        return scheduleError(error);
      }
    })
    .post("/task-requests/:requestId", async c => {
      try {
        const body = await readJson(c);
        const wrong = checkLibrary(body.libraryID);
        if (wrong) return wrong;
        const requestId = scheduleRequestId(c.req.param("requestId"));
        const input = parseCreateScheduledTaskRequest(body);
        const fingerprint = createHash("sha256").update(stringifyCanonicalJson(input)).digest("hex");
        const scope = scopeFor(c.req.raw);
        requireAdmission(c.req.raw);
        let receipt = context.schedules.getTaskCreationRequest(requestId);
        if (!receipt) {
          requireTarget(scope, input);
          if (scope) await requireEffect(scope, input);
          requireAdmission(c.req.raw);
          requireTarget(scope, input);
          receipt = context.schedules.createTaskForRequest(input, { requestId, fingerprint });
        }
        requireVisibleReceipt(scope, receipt);
        if (receipt.fingerprint !== fingerprint)
          throw new ScheduleConflictError("Scheduled task creation request already has different input");
        if (!receipt.task)
          throw new ScheduleConflictError("Scheduled task created by this request has been deleted");
        return jsonResponse({ task: receipt.task }, 201);
      } catch (error) {
        if (error instanceof ApplicationError && error.code === "invalid_request") return errorResponse(400, error.message);
        if (error instanceof ProtocolValidationError || error instanceof SessionAccessDenied || error instanceof ScheduleConflictError)
          return scheduleError(error);
        return errorResponse(500, "Could not confirm scheduled task creation");
      }
    })
    .get("/tasks/:id", (c) => {
      try {
        return jsonResponse({
          task: getTask(c.req.param("id"), scopeFor(c.req.raw)),
        });
      } catch (error) {
        return scheduleError(error);
      }
    })
    .patch("/tasks/:id", async (c) => {
      try {
        const { expectedUpdatedAt, ...input } = parseUpdateScheduledTaskRequest(await readJson(c));
        const scope = scopeFor(c.req.raw);
        const id = c.req.param("id");
        if (scope) {
          const before = getTask(id, scope);
          const target = { ...before, ...input };
          requireTarget(scope, target);
          const onlyStopping = (input.status === "paused" || input.status === "completed") && Object.keys(input).length === 1;
          if (!onlyStopping) {
            await requireEffect(scope, target);
            requireUnchanged(before, scope);
          }
        }
        return jsonResponse({
          task: context.schedules.updateTask(id, input, expectedUpdatedAt),
        });
      } catch (error) {
        return scheduleError(error);
      }
    })
    .delete("/tasks/:id", (c) => {
      try {
        const id = c.req.param("id");
        const scope = scopeFor(c.req.raw);
        if (scope) {
          getTask(id, scope);
          if (context.schedules.listRuns({ taskId: id, limit: 1, includes: run => !visibleRun(run, scope, context.schedules) }).length)
            return errorResponse(403, "The Desktop credential does not allow deleting this scheduled task's history");
        }
        context.schedules.removeTask(id);
        return jsonResponse({ removed: true });
      } catch (error) {
        return scheduleError(error);
      }
    })
    .post("/tasks/:id/run", async (c) => {
      try {
        const body = await readJson(c);
        const wrong = checkLibrary(body.libraryID);
        if (wrong) return wrong;
        const id = c.req.param("id");
        const scope = scopeFor(c.req.raw);
        const requestId = scheduleRequestId(body.requestId);
        if (!scope) return jsonResponse(context.schedules.requestRun(id, requestId), 202);
        const task = getTask(id, scope);
        const current = context.schedules.getRunRequest(id, requestId);
        if (current.status === "accepted") return jsonResponse(receiptFor(scope, current), 202);
        await requireEffect(scope, task);
        requireUnchanged(task, scope);
        const accepted = context.schedules.requestRun(id, requestId, async latest =>
          scope.allowsTask(latest) && !(await scope.checkEffect(latest)) && scope.allowsTask(latest));
        return jsonResponse(receiptFor(scope, accepted), 202);
      } catch (error) {
        return scheduleError(error, 500);
      }
    })
    .get("/tasks/:id/run-requests/:requestId", (c) => {
      try {
        const wrong = checkLibrary(c.req.query("libraryID"));
        if (wrong) return wrong;
        const id = c.req.param("id");
        const scope = scopeFor(c.req.raw);
        if (scope) getTask(id, scope);
        return jsonResponse(receiptFor(scope, context.schedules.getRunRequest(id, scheduleRequestId(c.req.param("requestId")))));
      } catch (error) {
        return scheduleError(error, 500);
      }
    })
    .get("/runs", (c) => {
      const unread = c.req.query("unread");
      if (unread && unread !== "true" && unread !== "false") {
        return errorResponse(400, "unread must be true or false");
      }
      try {
        const scope = scopeFor(c.req.raw);
        const taskId = c.req.query("taskId");
        if (scope && taskId) getTask(taskId, scope);
        const runs = context.schedules.listRuns({
          taskId,
          ...(unread ? { unread: unread === "true" } : {}),
          limit: readLimit(c.req.query("limit")),
          ...(scope && { includes: scopedRuns(scope) }),
        });
        return jsonResponse({ runs: scope ? runs.map(run => publicRun(run, scope)) : runs });
      } catch (error) {
        return scheduleError(error);
      }
    })
    .patch("/runs/:id/read", async (c) => {
      try {
        const body = await readJson(c);
        if (typeof body?.unread !== "boolean") return errorResponse(400, "unread must be a boolean");
        const id = c.req.param("id");
        const scope = scopeFor(c.req.raw);
        if (scope) {
          const run = context.schedules.getRun(id);
          if (!visibleRun(run, scope, context.schedules))
            return errorResponse(404, `Scheduled run not found: ${id}`);
          getTask(run.taskId, scope);
        }
        const run = context.schedules.markRunRead(id, body.unread);
        return jsonResponse({ run: scope ? publicRun(run, scope) : run });
      } catch (error) {
        return scheduleError(error);
      }
    });
}

function visibleRun(run: ScheduledRunRecord, scope: ScopedSchedule, schedules: Pick<ScheduledTaskService, "getRunTarget">): boolean {
  const target = schedules.getRunTarget(run.id);
  return target ? scope.allowsRunTarget(target) : !!run.sessionId && scope.allowsRunSession(run.sessionId);
}

function publicRun(run: ScheduledRunRecord, scope: ScopedSchedule): ScheduledRunRecord {
  if (run.sessionId && scope.allowsRunSession(run.sessionId)) return run;
  const { sessionId: _sessionId, runId: _runId, ...visible } = run;
  return visible;
}

export function scheduleActivity(
  request: Request, hub: HttpEventHub, access: SessionAccess,
  schedules: Pick<ScheduledTaskService, "getTask" | "getRunTarget" | "listTasks" | "listActivityRuns">, libraryId: string,
  scopeFor?: ScheduleScope,
): Response {
  const scope = scopeFor?.(request);
  const known = new Map<string, ScheduledRunRecord>();
  const knownTasks = new Set<string>();
  const canReadRun = (run: ScheduledRunRecord): boolean => {
    if (!scope) return true;
    try {
      return visibleRun(run, scope, schedules) && scope.allowsTask(schedules.getTask(run.taskId));
    } catch {
      return false;
    }
  };
  const baseline = (cursor: number): ScheduledActivityUpdate => {
    const runs = schedules.listActivityRuns().filter(canReadRun);
    known.clear();
    knownTasks.clear();
    if (scope) for (const task of schedules.listTasks()) if (scope.allowsTask(task)) knownTasks.add(task.id);
    for (const run of runs) known.set(run.id, run);
    return { libraryID: libraryId, cursor, delivery: "baseline", runs: scope ? runs.map(run => publicRun(run, scope)) : runs };
  };
  const change = (event: SessionEventRecord): ScheduledActivityUpdate | undefined => {
    const update = { libraryID: libraryId, cursor: event.seq, delivery: "live", eventType: event.type } as const;
    if (event.type === "scheduled.task.deleted" && typeof event.payload.taskId === "string") {
      if (scope && !knownTasks.delete(event.payload.taskId)) return;
      for (const [id, run] of known) if (run.taskId === event.payload.taskId) known.delete(id);
      return { ...update, runs: [], removedTaskId: event.payload.taskId };
    }
    if (event.type === "session.deleted" && Array.isArray(event.payload.sessionIds)) {
      const deleted = new Set(event.payload.sessionIds);
      if (scope) {
        if ([...known.values()].some(run => run.sessionId && deleted.has(run.sessionId))) return baseline(event.seq);
        return;
      }
      const runs: ScheduledRunRecord[] = [];
      for (const run of known.values()) {
        if (!run.sessionId || !deleted.has(run.sessionId)) continue;
        const current = { ...run, sessionId: undefined };
        known.set(run.id, current);
        runs.push(current);
      }
      if (runs.length) return { ...update, runs };
      return;
    }
    if (event.type !== "scheduled.run.created" && event.type !== "scheduled.run.updated") return;
    const value = event.payload.run;
    if (!value || typeof value !== "object" || !("id" in value) || typeof value.id !== "string") return;
    const run = value as ScheduledRunRecord;
    if (!canReadRun(run)) return known.has(run.id) ? baseline(event.seq) : undefined;
    if (scope) knownTasks.add(run.taskId);
    known.set(run.id, run);
    return {
      ...update, runs: [scope ? publicRun(run, scope) : run],
      ...(typeof event.payload.previousStatus === "string" && { previousStatus: event.payload.previousStatus }),
    };
  };
  return hub.sessionActivity(request, access, event =>
    event.type.startsWith("scheduled.") || event.type === "session.deleted", baseline, change, {
    empty: { runs: [] },
    reminder(event): ActivityReminder | undefined {
      if (event.type !== "scheduled.run.created" && event.type !== "scheduled.run.updated") return;
      const run = event.payload.run as ScheduledRunRecord | undefined;
      if (!run?.unread || event.payload.previousStatus === run.status || !canReadRun(run)) return;
      const status = run.status === "succeeded" ? "completed" : run.status === "needs_attention" ? "needs_input" : run.status;
      if (status !== "completed" && status !== "failed" && status !== "needs_input") return;
      const sessionId = scope ? publicRun(run, scope).sessionId : run.sessionId;
      return { id: `scheduled:${run.id}:${status}`, status, sessionId };
    },
  });
}
