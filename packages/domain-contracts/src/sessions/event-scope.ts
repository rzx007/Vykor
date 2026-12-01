import type { SessionEventRecord } from "./records.js";

/** Trusted streams include globals; restricted streams receive only their session and its deletion. */
export function matchesSessionEventScope(
  event: Pick<SessionEventRecord, "sessionId" | "type" | "payload">,
  sessionId?: string,
  includeGlobal = true,
): boolean {
  if (!includeGlobal) {
    if (!sessionId) return false;
    return event.sessionId === sessionId || (event.sessionId === undefined && event.type === "session.deleted"
      && Array.isArray(event.payload.sessionIds) && event.payload.sessionIds.includes(sessionId));
  }
  return !sessionId || event.sessionId === undefined || event.sessionId === sessionId;
}
