import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_RETENTION_POLICY, SessionStore } from "@vykor/services";
import type { SessionEventRecord } from "@vykor/domain-contracts/sessions";
import { ApplicationEventService } from "../application-event-service.js";

describe("session event scope across durable replay and live delivery", () => {
  it("requires a snapshot for a cursor predating this event service, even with the same library", async () => {
    const directory = mkdtempSync(join(tmpdir(), "vykor-event-restart-"));
    const store = new SessionStore({ path: join(directory, "sessions.db") });
    const original = new ApplicationEventService(store.conversations);
    try {
      store.sessions.create({ id: "a", cwd: directory, model: "test" });
      store.conversations.createMessage({ id: "m", sessionId: "a", role: "assistant" });
      store.conversations.upsertMessagePart({ id: "p", sessionId: "a", messageId: "m", type: "text", text: "" });
      const after = original.checkpoint();
      original.broadcastEvent(store.incrementalOutput.appendMessagePartDelta({
        sessionId: "a", messageId: "m", partId: "p", field: "text", delta: "recovered",
      }));
      original.close();
      const replacement = new ApplicationEventService(store.conversations);
      try {
        const through = replacement.checkpoint();
        const state = replacement.subscribeState({ sessionId: "a", after });
        store.sessions.archive("a");
        replacement.broadcastSince(after);
        expect((await state.stream[Symbol.asyncIterator]().next()).value)
          .toEqual({ kind: "resync_required", sessionId: "a", through });
      } finally { replacement.close(); }
    } finally { original.close(); store.close(); rmSync(directory, { recursive: true, force: true }); }
  });

  it("never publishes a rolled back transient event or skips a reused sequence", async () => {
    const directory = mkdtempSync(join(tmpdir(), "vykor-event-rollback-"));
    const store = new SessionStore({ path: join(directory, "sessions.db") });
    const events = new ApplicationEventService(store.conversations);
    try {
      const session = store.sessions.create({ id: "a", cwd: directory, model: "test" });
      const before = events.checkpoint();
      const iterator = events.subscribe({ sessionId: "a", after: before }).stream[Symbol.asyncIterator]();
      const pending = iterator.next();
      expect(() => store.transaction(() => {
        const event = store.conversations.appendEventInMemory({
          sessionId: "a", type: "session.message.part.delta",
          payload: { sessionId: "a", messageId: "m", partId: "p", field: "text", delta: "discard" },
        }, false);
        events.broadcastEvent(event);
        events.broadcastSince(before);
        throw new Error("rollback");
      })).toThrow("rollback");
      await Promise.resolve();
      const committed = store.conversations.appendEvent({ sessionId: "a", type: "session.updated", payload: { session } });
      events.broadcastSince(before);
      expect((await pending).value).toEqual(committed);
      await iterator.return?.();
    } finally { events.close(); store.close(); rmSync(directory, { recursive: true, force: true }); }
  });

  it("recovers only readers affected by selective history pruning and keeps other sessions live", async () => {
    const directory = mkdtempSync(join(tmpdir(), "vykor-event-prune-"));
    const store = new SessionStore({ path: join(directory, "sessions.db") });
    const events = new ApplicationEventService(store.conversations);
    try {
      store.sessions.create({ id: "old", cwd: directory, model: "test" });
      const current = store.sessions.create({ id: "current", cwd: directory, model: "test" });
      const after = events.checkpoint();
      const affected = events.subscribeState({ sessionId: "old", after });
      const raw = events.subscribe({ sessionId: "old", after });
      const other = events.subscribeState({ sessionId: "current", after });
      store.sessions.archive("old");
      const fence = store.conversations.appendEvent({ type: "session.updated", sessionId: "current", payload: { session: current } });
      events.broadcastSince(after);
      expect(store.applyRetention({ ...DEFAULT_RETENTION_POLICY, durableEventMaxAgeMs: 0 }, Date.now() + 1000).events).toBeGreaterThan(0);
      expect(raw.signal.reason).toMatchObject({ name: "ApplicationEventHistoryError", lastConsumedCursor: after });
      for (const subscription of [affected, events.subscribeState({ sessionId: "old", after })]) {
        expect((await subscription.stream[Symbol.asyncIterator]().next()).value)
          .toEqual({ kind: "resync_required", sessionId: "old", through: fence.seq });
      }
      expect((await other.stream[Symbol.asyncIterator]().next()).value).toEqual(fence);
    } finally { events.close(); store.close(); rmSync(directory, { recursive: true, force: true }); }
  });

  it("discards transient data after a hard deletion even if the session ID is reused", async () => {
    const directory = mkdtempSync(join(tmpdir(), "vykor-event-reuse-"));
    const store = new SessionStore({ path: join(directory, "sessions.db") });
    const events = new ApplicationEventService(store.conversations);
    try {
      store.sessions.create({ id: "a", cwd: directory, model: "test" });
      const after = events.checkpoint();
      events.broadcastEvent(store.conversations.appendEventInMemory({
        sessionId: "a", type: "session.message.part.delta",
        payload: { sessionId: "a", messageId: "m", partId: "p", field: "text", delta: "private" },
      }, false));
      store.conversationTransactions.deleteSessionTree("a");
      store.sessions.create({ id: "a", cwd: directory, model: "test" });
      const state = events.subscribeState({ sessionId: "a", after, includeGlobal: false });
      expect((await state.stream[Symbol.asyncIterator]().next()).value)
        .toEqual({ kind: "resync_required", sessionId: "a", through: events.checkpoint() });
    } finally { events.close(); store.close(); rmSync(directory, { recursive: true, force: true }); }
  });

  it("projects only the requested deletion ID consistently for restricted history, replay and live", async () => {
    const directory = mkdtempSync(join(tmpdir(), "vykor-restricted-event-scope-"));
    const store = new SessionStore({ path: join(directory, "sessions.db") });
    const events = new ApplicationEventService(store.conversations);
    try {
      store.sessions.create({ id: "parent", cwd: directory, model: "fixture" });
      store.sessions.create({ id: "child", parentId: "parent", cwd: directory, model: "fixture" });
      const other = store.sessions.create({ id: "other", cwd: directory, model: "fixture" });
      const before = store.conversations.latestEventSeq();
      const live = ["parent", "child", "other"].map(sessionId => ({ sessionId,
        iterator: events.subscribe({ after: before, sessionId, includeGlobal: false }).stream[Symbol.asyncIterator](),
      }));
      store.conversationTransactions.deleteSessionTree("parent");
      const fence = store.conversations.appendEvent({ type: "session.updated", sessionId: "other", payload: { session: other } });
      events.broadcastSince(before);
      for (const { sessionId, iterator } of live) {
        const history = events.list({ afterSeq: before, sessionId, includeGlobal: false, limit: 1 });
        expect(history).toHaveLength(1);
        if (sessionId === "other") expect(history).toEqual([fence]);
        else expect(history[0]).toMatchObject({ type: "session.deleted", payload: { sessionIds: [sessionId] } });
        expect(await iterator.next()).toEqual({ done: false, value: history[0] });
        const replay = events.subscribe({ after: before, sessionId, includeGlobal: false }).stream[Symbol.asyncIterator]();
        try { expect(await replay.next()).toEqual({ done: false, value: history[0] }); }
        finally { await replay.return?.(); await iterator.return?.(); }
      }
      expect(events.list({ afterSeq: before, includeGlobal: false })).toEqual([]);
      expect(store.conversations.listEvents({ afterSeq: before })[0])
        .toMatchObject({ type: "session.deleted", payload: { sessionIds: ["parent", "child"] } });
    } finally { events.close(); store.close(); rmSync(directory, { recursive: true, force: true }); }
  });

  it("delivers a parent-tree deletion to parent, child and global subscribers just as replay does", async () => {
    const directory = mkdtempSync(join(tmpdir(), "vykor-event-scope-"));
    const store = new SessionStore({ path: join(directory, "sessions.db") });
    const events = new ApplicationEventService(store.conversations);
    try {
      store.sessions.create({ id: "parent", cwd: directory, model: "fixture" });
      store.sessions.create({ id: "child", parentId: "parent", cwd: directory, model: "fixture" });
      store.sessions.create({ id: "other", cwd: directory, model: "fixture" });
      const before = store.conversations.latestEventSeq();
      const subscriptions = ["parent", "child", "other", undefined].map(sessionId => ({
        sessionId,
        iterator: events.subscribe({ after: before, sessionId }).stream[Symbol.asyncIterator](),
      }));
      expect(store.conversationTransactions.deleteSessionTree("parent")).toEqual(["parent", "child"]);
      events.broadcastSince(before);
      const pending = subscriptions.map(({ iterator }) => iterator.next());
      // Closing wakes a missing live delivery too, so the regression never waits on a timeout.
      events.close();
      const received = await Promise.all(pending);
      for (const [index, subscription] of subscriptions.entries()) {
        const replay = store.conversations.listEvents({ afterSeq: before, sessionId: subscription.sessionId, limit: 128 });
        expect(replay).toHaveLength(1);
        expect(replay[0]).toMatchObject({ type: "session.deleted", payload: { sessionIds: ["parent", "child"] } });
        expect(received[index]).toMatchObject({ done: false, value: replay[0] });
        await subscription.iterator.return?.();
        const recovered = new ApplicationEventService(store.conversations);
        const restored = recovered.subscribe({ after: before, sessionId: subscription.sessionId }).stream[Symbol.asyncIterator]();
        try { expect(await restored.next()).toMatchObject({ done: false, value: replay[0] }); }
        finally { await restored.return?.(); recovered.close(); }
      }
      expect(events.subscriberCount).toBe(0);
    } finally { events.close(); store.close(); rmSync(directory, { recursive: true, force: true }); }
  });

  it("matches historical and live global events without leaking another session's private events", async () => {
    const durable: SessionEventRecord[] = [];
    const service = new ApplicationEventService({
      latestEventSeq: () => durable.at(-1)?.seq ?? 0,
      listEvents: ({ afterSeq = 0, sessionId, limit } = {}) => durable
        .filter(event => event.seq > afterSeq && (!sessionId || event.sessionId === undefined || event.sessionId === sessionId))
        .slice(0, limit),
    });
    const live = service.subscribe({ sessionId: "wanted" }).stream[Symbol.asyncIterator]();
    try {
      for (const [index, sessionId] of ["wanted", "foreign", undefined, undefined, "wanted"].entries()) {
        const event: SessionEventRecord = {
          id: `event-${index + 1}`, seq: index + 1, schemaVersion: 1,
          type: index === 3 ? "session.deleted" : "session.updated",
          ...(sessionId ? { sessionId } : {}), payload: {}, createdAt: index,
        };
        durable.push(event); service.broadcastEvent(event);
      }
      const received: SessionEventRecord[] = [];
      for await (const event of { [Symbol.asyncIterator]: () => live }) {
        received.push(event);
        // This session-owned fence arrives with or without the regression,
        // avoiding timing assumptions when checking the preceding global events.
        if (event.seq === 5) break;
      }
      expect(received).toEqual(service.list({ sessionId: "wanted", limit: 128 }));
      expect(received.map(event => event.seq)).toEqual([1, 3, 4, 5]);
    } finally { service.close(); await live.return?.(); }
  });
});
