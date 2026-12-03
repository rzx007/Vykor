import { sessionEventSchemaVersion } from "@vykor/protocol";
import { applyEvent, applySessionSnapshot } from "./reducer.js";
import type { SessionEventRecord, SessionStateSnapshot, VykorClientState } from "../types/index.js";

/** A session SSE stream is ordered, so its cursor replaces a retained event log. */
export function applySessionStreamEvent(
  state: VykorClientState,
  event: SessionEventRecord,
): VykorClientState {
  if (event.seq <= state.lastSeq) return state;
  const next = applyEvent({ ...state, eventsBySeq: {} }, event);
  return { ...next, eventsBySeq: {} };
}

export function applySessionStreamSnapshot(
  state: VykorClientState,
  snapshot: SessionStateSnapshot,
): VykorClientState {
  if (snapshot.cursor < state.lastSeq) return state;
  return { ...applySessionSnapshot(state, snapshot), eventsBySeq: {} };
}

const MAX_TEXT_DELTA_BATCH = 64;

function isSupportedTextDelta(event: SessionEventRecord): boolean {
  return event.type === "session.message.part.delta" &&
    event.schemaVersion === sessionEventSchemaVersion(event.type);
}

/** A single pending read can outlive a batch deadline or find the next durable event. */
export async function* batchSessionTextDeltas(
  open: (signal: AbortSignal) => AsyncIterable<SessionEventRecord>,
  delayMs: number,
  signal?: AbortSignal,
): AsyncIterable<SessionEventRecord | SessionEventRecord[]> {
  const connection = new AbortController();
  const streamSignal = signal ? AbortSignal.any([connection.signal, signal]) : connection.signal;
  const iterator = open(streamSignal)[Symbol.asyncIterator]();
  const read = async () => {
    try {
      return await iterator.next();
    } catch (error) {
      return { error };
    }
  };
  try {
    let pending = read();
    while (!streamSignal.aborted) {
      const item = await pending;
      if (streamSignal.aborted) return;
      if ("error" in item) throw item.error;
      if (item.done) return;
      if (!isSupportedTextDelta(item.value)) {
        yield item.value;
        if (streamSignal.aborted) return;
        pending = read();
        continue;
      }

      const batch = [item.value];
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), delayMs); });
      try {
        pending = read();
        while (batch.length < MAX_TEXT_DELTA_BATCH && !streamSignal.aborted) {
          const next = await Promise.race([pending, deadline]);
          if (next === undefined || "error" in next || next.done || !isSupportedTextDelta(next.value)) break;
          batch.push(next.value);
          pending = read();
        }
      } finally {
        clearTimeout(timer);
      }
      if (!streamSignal.aborted) yield batch;
    }
  } finally {
    connection.abort();
    await iterator.return?.();
  }
}
