import type { ActivityReminder, PermissionRequestRecord, SessionActivitySummary, SessionActivityUpdate, SessionEventRecord, SessionGoal, SessionRecord, SessionRunRecord } from "@vykor/protocol";
import { projectSessionActivitySummary, visiblePendingPermission } from "@vykor/protocol";
import type { SessionQueryService } from "../../application/session/session-query-service.js";
import { sessionSidebarRecord, type SessionAccess } from "../control/session-access.js";
import { errorResponse } from "../support.js";
import type { HttpEventHub } from "./events.js";

function changesActivity(event: SessionEventRecord): boolean {
  return event.type === "session.created" || event.type === "session.updated" ||
    event.type === "session.archived" || event.type === "session.closing" ||
    event.type === "session.goal.created" || event.type === "session.goal.updated" ||
    event.type.startsWith("session.run.") || event.type.startsWith("permission.") ||
    event.type === "session.message.created";
}

function setsAttention(event: SessionEventRecord): boolean {
  if (event.type === "session.message.created" || event.type === "permission.asked") return true;
  if (event.type !== "session.run.updated") return false;
  const run = event.payload.run;
  return !!run && typeof run === "object" && "status" in run &&
    "startedAt" in run && typeof run.startedAt === "number" && event.payload.previousStatus !== run.status &&
    (run.status === "completed" || run.status === "failed" || run.status === "interrupted");
}

const baselineEventTypes = [
  "session.message.created", "permission.asked", "permission.replied",
  "session.goal.created", "session.goal.updated", "session.run.updated",
];

function suppliesBaselineCursor(event: SessionEventRecord): boolean {
  return setsAttention(event) || event.type === "permission.replied" ||
    event.type === "session.goal.created" || event.type === "session.goal.updated";
}

export function scopedSessionActivity(
  request: Request,
  access: SessionAccess,
  hub: HttpEventHub,
  queries: SessionQueryService,
  facts: {
    libraryId: string;
    latestCursors(ids: ReadonlySet<string>, types: readonly string[], matches: (event: SessionEventRecord) => boolean): ReadonlyMap<string, number>;
    runs(sessionId?: string): SessionRunRecord[];
    permissions(sessionId?: string): PermissionRequestRecord[];
    goal(sessionId: string): SessionGoal | undefined;
  },
): Response {
  if (!access.isScoped(request)) return errorResponse(403, "An ordinary session credential is required");
  const visible = new Map<string, SessionActivitySummary>();
  const allowed = (id: string) => {
    const session = queries.getSession(id);
    return session && access.sessionFilter(request)?.(session) ? session : undefined;
  };
  const summary = (session: SessionRecord, activitySeq: number, run?: SessionRunRecord, permission?: PermissionRequestRecord) => {
    const record = sessionSidebarRecord(session);
    if (record.parentId && !allowed(record.parentId)) {
      delete record.parentId;
      record.metadata.fork = true;
    }
    return projectSessionActivitySummary(record, activitySeq, run, permission, facts.goal(session.id));
  };
  const baseline = (cursor: number): SessionActivityUpdate => {
    const sessions = queries.listSessions({ includeArchived: true, includeChildren: true }, access.sessionFilter(request));
    const ids = new Set(sessions.map(session => session.id));
    const cursors = facts.latestCursors(ids, baselineEventTypes, suppliesBaselineCursor);
    const runs = new Map<string, SessionRunRecord>();
    const permissions = new Map<string, PermissionRequestRecord>();
    for (const run of facts.runs()) {
      if (ids.has(run.sessionId) && preferredRun(run, runs.get(run.sessionId))) runs.set(run.sessionId, run);
    }
    for (const permission of facts.permissions()) {
      if (ids.has(permission.sessionId) && visiblePendingPermission(permission) &&
          permission.updatedAt >= (permissions.get(permission.sessionId)?.updatedAt ?? 0))
        permissions.set(permission.sessionId, permission);
    }
    for (const session of sessions) {
      visible.set(session.id, summary(session, cursors.get(session.id) ?? 0, runs.get(session.id), permissions.get(session.id)));
    }
    return { libraryID: facts.libraryId, cursor, delivery: "baseline", sessions: [...visible.values()] };
  };
  const change = (event: SessionEventRecord): SessionActivityUpdate | undefined => {
    const removedSessionIds: string[] = [];
    const outsideScopeSessionIds: string[] = [];
    const sessions: SessionActivitySummary[] = [];
    if (event.type === "session.deleted" && Array.isArray(event.payload.sessionIds)) {
      for (const id of event.payload.sessionIds)
        if (typeof id === "string" && !allowed(id) && visible.delete(id)) removedSessionIds.push(id);
    } else if (event.sessionId) {
      const id = event.sessionId;
      const session = allowed(id) ? queries.getSessionListRecord(id) : undefined;
      if (session) {
        const previous = visible.get(id);
        const current = summary(
          session,
          previous?.activitySeq ?? 0,
          facts.runs(id).reduce<SessionRunRecord | undefined>((selected, run) => preferredRun(run, selected) ? run : selected, undefined),
          facts.permissions(id).filter(visiblePendingPermission)
            .sort((a, b) => b.updatedAt - a.updatedAt)[0],
        );
        if (setsAttention(event) || previous?.executionState !== current.executionState ||
            previous?.permissionId !== current.permissionId || previous?.attentionId !== current.attentionId)
          current.activitySeq = event.seq;
        if (event.type === "permission.replied" && current.permissionId && current.permissionId !== previous?.permissionId) {
          // A newer prompt was resolved. Rediscovering a pending older prompt is not a new request.
          const prior = facts.latestCursors(new Set([id]), ["permission.asked"], candidate => {
            const request = candidate.payload.request;
            return candidate.type === "permission.asked" && !!request && typeof request === "object" &&
              "id" in request && request.id === current.permissionId;
          });
          current.activitySeq = prior.get(id) ?? 0;
        }
        visible.set(id, current);
        sessions.push(current);
      } else if (visible.delete(id)) {
        if (queries.getSession(id)) outsideScopeSessionIds.push(id);
        else removedSessionIds.push(id);
      }
    }
    if (sessions.length === 0 && removedSessionIds.length === 0 && outsideScopeSessionIds.length === 0) return;
    return {
      libraryID: facts.libraryId, cursor: event.seq, delivery: "live", sessions, eventType: event.type,
      ...(removedSessionIds.length > 0 && { removedSessionIds }),
      ...(outsideScopeSessionIds.length > 0 && { outsideScopeSessionIds }),
    };
  };
  const reminder = (event: SessionEventRecord): ActivityReminder | undefined => {
    if (!event.sessionId || event.type !== "permission.asked" && event.type !== "session.goal.updated" &&
        event.type !== "session.run.updated") return;
    const session = allowed(event.sessionId);
    if (!session) return;
    const sessionId = session.id;
    if (event.type === "permission.asked") {
      const asked = event.payload.request as PermissionRequestRecord | undefined;
      const permissionId = asked?.id;
      if (permissionId && facts.permissions(sessionId).some(item => item.id === permissionId && visiblePendingPermission(item)))
        return { id: `permission:${permissionId}`, sessionId, permissionId, status: "needs_input" };
    }
    if (event.type === "session.goal.updated") {
      const goal = event.payload.goal as SessionGoal | undefined;
      if (goal?.sessionId !== sessionId) return;
      const { executionState: status, attentionId } = projectSessionActivitySummary(session, event.seq, undefined, undefined, goal);
      if (status === "needs_input") {
        const current = projectSessionActivitySummary(session, event.seq, undefined, undefined, facts.goal(sessionId));
        if (attentionId && attentionId === current.attentionId)
          return { id: attentionId, sessionId, attentionId, status };
      } else if ((!session.parentId || !allowed(session.parentId)) && (status === "completed" || status === "failed")) {
        const id = `goal:${goal.id}:${goal.objectiveVersion}:${status}`;
        const attempt = goal.stopReason?.runId ?? goal.stopReason?.at;
        return { id: status === "failed" ? `${id}:${attempt}` : id, sessionId, status };
      }
    }
    if (event.type === "session.run.updated" && (!session.parentId || !allowed(session.parentId)) && setsAttention(event)) {
      const run = event.payload.run as SessionRunRecord;
      if (run.sessionId === sessionId && !run.metadata.goalId && !run.metadata.scheduledRunId &&
          (run.status === "completed" || run.status === "failed"))
        return { id: `run:${run.id}:${run.status}`, sessionId, status: run.status };
    }
  };
  return hub.sessionActivity(request, access, event =>
    event.type === "session.deleted"
      ? Array.isArray(event.payload.sessionIds) && event.payload.sessionIds.some(id => typeof id === "string" && visible.has(id))
      : !!event.sessionId && changesActivity(event) && (visible.has(event.sessionId) || !!allowed(event.sessionId)),
    baseline, change, { observesHistory: id => visible.has(id) || !!allowed(id), reminder, empty: { sessions: [] } },
  );
}

function runPriority(run?: SessionRunRecord): number {
  if (run?.status === "running") return 3;
  if (run?.status === "pending") return 2;
  return run?.startedAt === undefined ? 0 : 1;
}

function preferredRun(candidate: SessionRunRecord, selected?: SessionRunRecord): boolean {
  const priority = runPriority(candidate);
  if (priority === 0) return false;
  if (!selected) return true;
  const current = runPriority(selected);
  if (priority !== current) return priority > current;
  const candidateAt = candidate.startedAt ?? candidate.createdAt;
  const selectedAt = selected.startedAt ?? selected.createdAt;
  return candidateAt > selectedAt || candidateAt === selectedAt && candidate.updatedAt >= selected.updatedAt;
}
