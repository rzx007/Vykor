import { expect, it, vi } from "vitest";
import { syncEvents, type SyncEventsClient } from "../sync.js";
import type { SessionEventRecord, SessionMessagePartRecord, SessionStateSnapshot } from "../../types/index.js";

const session = { id: "s1", cwd: "/repo", title: "Chat", model: "fixture", status: "running" as const,
  metadata: {}, createdAt: 1, updatedAt: 1 };
const part: SessionMessagePartRecord = {
  id: "text", sessionId: session.id, messageId: "m1", seq: 1,
  type: "text", status: "running", text: "base", metadata: {}, createdAt: 1, updatedAt: 1,
};

function snapshot(cursor: number, parts = [part]): SessionStateSnapshot {
  return { cursor, session, parts, messages: [], inputs: [], runs: [], attempts: [], tasks: [], permissions: [] };
}

function delta(seq: number, text: string, partId = part.id, field = "text"): SessionEventRecord {
  return { id: `e${seq}`, seq, type: "session.message.part.delta", schemaVersion: 1, sessionId: session.id,
    payload: { sessionId: session.id, messageId: part.messageId, partId, field, delta: text }, createdAt: seq };
}

it("groups adjacent deltas before a durable event, keeps earlier states immutable, then refreshes on reconnect", async () => {
  const obsolete = { ...part, id: "obsolete", seq: 2, text: "old", metadata: {
    modelGeneration: { generationId: "g1", attempt: 1, superseded: true },
  } };
  const reads: number[] = [];
  const streamCursors: Array<number | undefined> = [];
  const client: SyncEventsClient = {
    sessions: { getState: async () => {
      const cursor = reads.length ? 9 : 1;
      reads.push(cursor);
      return cursor === 1 ? snapshot(cursor, [part, obsolete]) : snapshot(cursor, [{ ...part, text: "saved" }]);
    } },
    events: {
      list: async () => [],
      stream: async function* (options) {
        streamCursors.push(options?.cursor);
        yield delta(2, "A");
        yield delta(2, "duplicate");
        yield delta(3, "thinking", "reasoning", "reasoning");
        yield delta(4, "ignored", obsolete.id);
        yield { id: "e5", seq: 5, type: "session.updated", schemaVersion: 1, sessionId: session.id,
          payload: { session: { ...session, title: "Durable" } }, createdAt: 5 };
        yield delta(6, "B");
        yield delta(7, "C");
        throw new TypeError("stream dropped");
      },
    },
  };
  const iter = syncEvents(client, { sessionId: session.id, textDeltaBatchMs: 40, reconnectDelayMs: () => 0 })[Symbol.asyncIterator]();
  try {
    const initial = (await iter.next()).value;
    const first = (await iter.next()).value;
    expect(first.event.seq).toBe(4);
    expect(first.state.lastSeq).toBe(4);
    expect(first.state.buckets.s1.partsByMessageId.m1.map((item: SessionMessagePartRecord) => item.text))
      .toEqual(["baseA", "old", "thinking"]);
    expect((await iter.next()).value).toMatchObject({ event: { seq: 5 }, state: { sessions: { s1: { title: "Durable" } } } });
    const final = (await iter.next()).value;
    expect(final).toMatchObject({ event: { seq: 7 }, state: { lastSeq: 7 } });
    expect(final.state.buckets.s1.partsByMessageId.m1[0].text).toBe("baseABC");
    expect(initial.state.buckets.s1.partsByMessageId.m1[0].text).toBe("base");
    expect(first.state.buckets.s1.partsByMessageId.m1[0].text).toBe("baseA");
    expect((await iter.next()).value).toMatchObject({ source: "reconnecting", state: { lastSeq: 7 } });
    expect((await iter.next()).value).toMatchObject({ source: "snapshot", state: { lastSeq: 9 } });
    expect(reads).toEqual([1, 9]);
    expect(streamCursors).toEqual([1]);
  } finally {
    await iter.return?.();
  }
});

it("publishes a lone delta on the deadline and aborts the pending transport read on close", async () => {
  vi.useFakeTimers();
  let closeRead!: () => void;
  const openRead = new Promise<void>(resolve => { closeRead = resolve; });
  let streamSignal: AbortSignal | undefined;
  const client: SyncEventsClient = {
    sessions: { getState: async () => snapshot(1) },
    events: { list: async () => [], stream: async function* (options) {
      streamSignal = options?.signal;
      yield delta(2, "A");
      streamSignal?.addEventListener("abort", closeRead, { once: true });
      await openRead;
    } },
  };
  const iter = syncEvents(client, { sessionId: session.id, textDeltaBatchMs: 40 })[Symbol.asyncIterator]();
  try {
    await iter.next();
    let delivered = false;
    const pending = iter.next().then(value => { delivered = true; return value; });
    await vi.advanceTimersByTimeAsync(39);
    expect(delivered).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(delivered).toBe(true);
    expect((await pending).value).toMatchObject({ event: { seq: 2 }, state: { lastSeq: 2 } });
    await iter.return?.();
    expect(streamSignal?.aborted).toBe(true);
  } finally {
    closeRead();
    await iter.return?.();
    vi.useRealTimers();
  }
});

it.each([2, 3])("keeps the accepted event as the batch marker when the tail at %i is stale", async tail => {
  const accepted = delta(3, "A");
  const client: SyncEventsClient = {
    sessions: { getState: async () => snapshot(1) },
    events: { list: async () => [], stream: async function* () {
      yield accepted;
      yield delta(tail, "stale");
    } },
  };
  const iter = syncEvents(client, { sessionId: session.id, textDeltaBatchMs: 40 })[Symbol.asyncIterator]();
  try {
    await iter.next();
    const update = (await iter.next()).value;
    expect(update.event).toEqual(accepted);
    expect(update.state.lastSeq).toBe(3);
    expect(update.state.buckets.s1.partsByMessageId.m1[0].text).toBe("baseA");
    expect((await iter.next()).value).toMatchObject({ source: "reconnecting", state: { lastSeq: 3 } });
  } finally {
    await iter.return?.();
  }
});

it("delivers valid buffered text before rejecting an unsupported delta version", async () => {
  const client: SyncEventsClient = {
    sessions: { getState: async () => snapshot(1) },
    events: { list: async () => [], stream: async function* () {
      yield delta(2, "A");
      yield delta(3, "B");
      yield { ...delta(4, "bad"), schemaVersion: 999 };
    } },
  };
  const iter = syncEvents(client, { sessionId: session.id, textDeltaBatchMs: 40 })[Symbol.asyncIterator]();
  try {
    await iter.next();
    expect((await iter.next()).value).toMatchObject({ event: { seq: 3 }, state: { lastSeq: 3 } });
    await expect(iter.next()).rejects.toMatchObject({ name: "UnsupportedSessionEventSchemaVersionError", event: { seq: 4 } });
  } finally {
    await iter.return?.();
  }
});

it("discards pending text and releases the transport when the caller aborts before the deadline", async () => {
  const abort = new AbortController();
  let notifyRead!: () => void;
  const pendingRead = new Promise<void>(resolve => { notifyRead = resolve; });
  const client: SyncEventsClient = {
    sessions: { getState: async () => snapshot(1) },
    events: { list: async () => [], stream: async function* (options) {
      yield delta(2, "A");
      await new Promise<void>(resolve => {
        options?.signal?.addEventListener("abort", () => resolve(), { once: true });
        notifyRead();
      });
    } },
  };
  const iter = syncEvents(client, { sessionId: session.id, signal: abort.signal, textDeltaBatchMs: 30_000 })[Symbol.asyncIterator]();
  await iter.next();
  const pending = iter.next();
  await pendingRead;
  abort.abort();
  expect((await pending).done).toBe(true);
});

it.each([{ sessionId: session.id }, { textDeltaBatchMs: 40 }])("keeps per-event delivery without scoped opt-in: %j", async options => {
  const client: SyncEventsClient = {
    sessions: { getState: async () => snapshot(1) },
    events: { list: async () => [], stream: async function* () { yield delta(2, "A"); yield delta(3, "B"); } },
  };
  const iter = syncEvents(client, options)[Symbol.asyncIterator]();
  try {
    await iter.next();
    expect((await iter.next()).value).toMatchObject({ event: { seq: 2 }, state: { lastSeq: 2 } });
    expect((await iter.next()).value).toMatchObject({ event: { seq: 3 }, state: { lastSeq: 3 } });
  } finally {
    await iter.return?.();
  }
});
