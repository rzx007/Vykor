import { and, asc, desc, eq, gt, isNull, lte, or, placeholder, type SQL } from "drizzle-orm";
import { matchesSessionEventScope, type SessionEventRecord } from "@vykor/domain-contracts/sessions";
import type { DurableEventRegistry } from "../../session-runtime/events/event-registry.js";
import { decode } from "../../session-runtime/persistence/store-state.js";
import { sessionEvents } from "../../session-runtime/schema.js";
import type { StorageContext } from "../storage-context.js";

export interface SessionEventSelection {
  afterSeq?: number;
  sessionId?: string;
  includeGlobal?: boolean;
  type?: string;
}

const PAGE_SIZE = 128;

function* readPersistedRows(
  storage: StorageContext,
  selection: SessionEventSelection,
  newestFirst: boolean,
): Generator<typeof sessionEvents.$inferSelect, void> {
  const { sessionId, includeGlobal, type } = selection;
  let after = selection.afterSeq ?? -Infinity;
  let through = storage.state.nextEventSeq - 1;
  const filters: (SQL | undefined)[] = [];
  if (sessionId) {
    const global = isNull(sessionEvents.sessionId);
    const session = eq(sessionEvents.sessionId, sessionId);
    filters.push(includeGlobal === false && type !== undefined && type !== "session.deleted" ? session : or(session, includeGlobal === false
      ? and(global, eq(sessionEvents.type, "session.deleted"))
      : global));
  }
  if (type) filters.push(eq(sessionEvents.type, type));
  const page = storage.database.orm.select().from(sessionEvents)
    .where(and(...filters, gt(sessionEvents.seq, placeholder("after")), lte(sessionEvents.seq, placeholder("through"))))
    .orderBy(newestFirst ? desc(sessionEvents.seq) : asc(sessionEvents.seq)).limit(PAGE_SIZE).prepare();
  while (after < through) {
    // Finish the SQLite read before handing out records so callers can write in a visitor.
    const rows = page.all({ after, through });
    yield* rows;
    if (rows.length < PAGE_SIZE) return;
    const edge = rows[rows.length - 1]!.seq;
    if (newestFirst) through = edge - 1;
    else after = edge;
  }
}

/** SQLite owns committed events. The overlay provides pending and temporary events in the same sequence. */
export function* readSessionEvents(
  storage: StorageContext,
  registry: DurableEventRegistry,
  selection: SessionEventSelection = {},
  newestFirst = false,
): Generator<SessionEventRecord, void> {
  if (selection.includeGlobal === false && !selection.sessionId) return;
  const overlay = storage.state.events;
  const length = overlay.length;
  const after = selection.afterSeq ?? -Infinity;
  let start = 0;
  let end = length;
  while (start < end) {
    const middle = Math.floor((start + end) / 2);
    if (overlay[middle]!.seq <= after) start = middle + 1;
    else end = middle;
  }
  let index = newestFirst ? length - 1 : start;
  const nextOverlay = () => {
    while (index >= start && index < length) {
      const event = overlay[index]!;
      index += newestFirst ? -1 : 1;
      if ((!selection.type || event.type === selection.type) &&
          matchesSessionEventScope(event, selection.sessionId, selection.includeGlobal)) return event;
    }
  };

  const persisted = readPersistedRows(storage, selection, newestFirst);
  let row = persisted.next().value;
  let pending = nextOverlay();
  while (row || pending) {
    if (pending && (!row || (newestFirst ? pending.seq >= row.seq : pending.seq <= row.seq))) {
      // A mixed deletion also contains temporary IDs that exist only in this process.
      yield pending;
      if (pending.seq === row?.seq) row = persisted.next().value;
      pending = nextOverlay();
    } else if (row) {
      // Persisted refresh hints predate the desktop plugin installation store.
      if (row.type !== "plugin.desktop.changed" || row.sessionId !== null || row.schemaVersion !== 1) {
        if (row.id === null) throw new Error("Persisted session event is missing its ID");
        const sessionId = row.sessionId ?? undefined;
        const prepared = registry.prepareRead(row.type, row.schemaVersion, decode(row.payloadJson), sessionId);
        const event = { id: row.id, seq: row.seq, ...prepared, ...(sessionId && { sessionId }), createdAt: row.createdAt };
        if (matchesSessionEventScope(event, selection.sessionId, selection.includeGlobal)) yield event;
      }
      row = persisted.next().value;
    }
  }
}
