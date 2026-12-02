import { parseCreateScheduledTaskRequest, parseUpdateScheduledTaskRequest, ProtocolValidationError } from "@vykor/protocol";
import type { ScheduledTaskRecord } from "@vykor/protocol";
import { ScheduleConflictError } from "@vykor/services";
import { Hono } from "hono";

import type { ScheduledTaskService } from "../../daemon/scheduled-task-service.js";
import {
  errorResponse,
  jsonResponse,
  protocolValidationErrorResponse,
  readJson,
  readLimit,
} from "../support.js";

export interface ScheduleRoutesContext {
  libraryId: string;
  schedules: Pick<
    ScheduledTaskService,
    | "createTask"
    | "getTask"
    | "getRunRequest"
    | "listRuns"
    | "listTasks"
    | "markRunRead"
    | "removeTask"
    | "status"
    | "requestRun"
    | "updateTask"
  >;
}

function scheduleError(error: unknown, fallbackStatus = 400): Response {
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

function runRequestId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)) {
    throw new ProtocolValidationError("A valid requestId is required", "requestId");
  }
  return value;
}

export function createScheduleRoutes(context: ScheduleRoutesContext): Hono {
  const checkLibrary = (libraryID: unknown): Response | undefined => {
    if (typeof libraryID !== "string" || !libraryID) {
      throw new ProtocolValidationError("libraryID is required", "libraryID");
    }
    if (libraryID !== context.libraryId) {
      return jsonResponse({ code: "schedule_library_changed", error: "Schedule library has changed" }, 409);
    }
  };
  return new Hono()
    .get("/status", () => jsonResponse(context.schedules.status()))
    .get("/tasks", (c) => {
      const status = c.req.query("status");
      if (status && !["active", "paused", "completed"].includes(status)) {
        return errorResponse(400, "Unknown scheduled task status");
      }
      return jsonResponse({
        tasks: context.schedules.listTasks({
          ...(status
            ? { status: status as ScheduledTaskRecord["status"] }
            : {}),
        }),
      });
    })
    .post("/tasks", async (c) => {
      try {
        const input = parseCreateScheduledTaskRequest(await readJson(c));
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
    .get("/tasks/:id", (c) => {
      try {
        return jsonResponse({
          task: context.schedules.getTask(c.req.param("id")),
        });
      } catch (error) {
        return scheduleError(error);
      }
    })
    .patch("/tasks/:id", async (c) => {
      try {
        const { expectedUpdatedAt, ...input } = parseUpdateScheduledTaskRequest(await readJson(c));
        return jsonResponse({
          task: context.schedules.updateTask(c.req.param("id"), input, expectedUpdatedAt),
        });
      } catch (error) {
        return scheduleError(error);
      }
    })
    .delete("/tasks/:id", (c) => {
      try {
        context.schedules.removeTask(c.req.param("id"));
        return jsonResponse({ removed: true });
      } catch (error) {
        return scheduleError(error);
      }
    })
    .post("/tasks/:id/run", async (c) => {
      try {
        const body = await readJson(c);
        return checkLibrary(body.libraryID)
          ?? jsonResponse(context.schedules.requestRun(c.req.param("id"), runRequestId(body.requestId)), 202);
      } catch (error) {
        return scheduleError(error, 500);
      }
    })
    .get("/tasks/:id/run-requests/:requestId", (c) => {
      try {
        return checkLibrary(c.req.query("libraryID"))
          ?? jsonResponse(context.schedules.getRunRequest(c.req.param("id"), runRequestId(c.req.param("requestId"))));
      } catch (error) {
        return scheduleError(error, 500);
      }
    })
    .get("/runs", (c) => {
      const unread = c.req.query("unread");
      if (unread && unread !== "true" && unread !== "false") {
        return errorResponse(400, "unread must be true or false");
      }
      return jsonResponse({
        runs: context.schedules.listRuns({
          taskId: c.req.query("taskId") ?? undefined,
          ...(unread ? { unread: unread === "true" } : {}),
          limit: readLimit(c.req.query("limit")),
        }),
      });
    })
    .patch("/runs/:id/read", async (c) => {
      try {
        const body = await readJson(c);
        if (typeof body?.unread !== "boolean") return errorResponse(400, "unread must be a boolean");
        return jsonResponse({
          run: context.schedules.markRunRead(
            c.req.param("id"),
            body.unread,
          ),
        });
      } catch (error) {
        return scheduleError(error);
      }
    });
}
