import { describe, expect, it, vi } from "vitest";

import type { SessionEventRecord } from "@vykor/domain-contracts/sessions";

import { ApplicationEventService } from "../application-event-service.js";

function event(seq: number, sessionId = "s1"): SessionEventRecord {
  return {
    id: `event-${seq}`,
    seq,
    schemaVersion: 1,
    type: "session.updated",
    sessionId,
    payload: {},
    createdAt: seq,
  };
}

describe("ApplicationEventService", () => {
  it("merges only adjacent state updates beyond the snapshot and preserves raw events", async () => {
    let seq = 0;
    const service = new ApplicationEventService({ latestEventSeq: () => seq, listEvents: () => [] });
    try {
      const state = service.subscribeState({ sessionId: "s1" }).stream[Symbol.asyncIterator]();
      const raw = service.subscribe({ sessionId: "s1" }).stream[Symbol.asyncIterator]();
      const append = (delta: string) => service.broadcastEvent({
        ...event(++seq), type: "session.message.part.delta", payload: { messageId: "m", partId: "p", field: "text", delta },
      }, "transient");
      append("甲");
      service.markSnapshot(seq);
      append("乙");
      append("丙");
      for (const id of ["r1", "r1", "r2"]) service.broadcastEvent({
        ...event(++seq), type: "session.run.updated", payload: { run: { id } },
      }, "transient");
      expect((await state.next()).value).toMatchObject({ seq: 1, payload: { delta: "甲" } });
      expect((await state.next()).value).toMatchObject({ seq: 3, payload: { delta: "乙丙" } });
      expect((await state.next()).value).toMatchObject({ seq: 5 });
      expect((await state.next()).value).toMatchObject({ seq: 6 });
      for (let i = 1; i <= seq; i++) expect((await raw.next()).value.seq).toBe(i);
    } finally { service.close(); }
  });

  it("expires an unread initial backlog even if no further events arrive", () => {
    vi.useFakeTimers();
    const service = new ApplicationEventService({ latestEventSeq: () => 3, listEvents: () => [event(3)] });
    try {
      const pending = service.subscribe();
      const idle = service.subscribe({ after: 3 });
      vi.advanceTimersByTime(60_000);
      expect(pending.signal.reason).toMatchObject({ lastConsumedCursor: 0 });
      expect(idle.signal.aborted).toBe(false);
    } finally { service.close(); vi.useRealTimers(); }
  });

  it("also catches up persisted records sent over the original single-event API", async () => {
    const durable: SessionEventRecord[] = [];
    const service = new ApplicationEventService({
      latestEventSeq: () => durable.length,
      listEvents: ({ afterSeq = 0, limit = 128 } = {}) => durable.slice(afterSeq, afterSeq + limit),
    });
    try {
      const slow = service.subscribe({ sessionId: "s1" });
      for (let i = 1; i <= 2000; i++) {
        const item = event(i);
        durable.push(item);
        service.broadcastEvent(item);
      }
      expect(slow.signal.aborted).toBe(false);
      const iterator = slow.stream[Symbol.asyncIterator]();
      for (const item of durable) expect((await iterator.next()).value).toEqual(item);
      await iterator.return?.();
    } finally { service.close(); }
  });

  it("bounds transient bytes independently per session and across many sessions", async () => {
    let seq = 0;
    const service = new ApplicationEventService({ latestEventSeq: () => seq, listEvents: () => [] });
    const append = (sessionId: string) => service.broadcastEvent({
      ...event(++seq, sessionId), type: "session.message.part.delta", payload: { delta: "文".repeat(200_000) },
    });
    try {
      const first = service.subscribeState({ sessionId: "first" });
      const second = service.subscribeState({ sessionId: "second" });
      append("first");
      append("first");
      append("second");
      expect((await first.stream[Symbol.asyncIterator]().next()).value).toMatchObject({ kind: "resync_required", sessionId: "first" });
      expect((await second.stream[Symbol.asyncIterator]().next()).value).toMatchObject({ seq: 3 });
      const globalVictim = service.subscribeState({ sessionId: "old", after: seq });
      append("old");
      for (let i = 0; i < 18; i++) append("other-" + i);
      expect((await globalVictim.stream[Symbol.asyncIterator]().next()).value).toMatchObject({ kind: "resync_required", sessionId: "old" });
    } finally { service.close(); }
  });
  it("preserves a history read failure in both the iterator and termination signal", async () => {
    const failure = new Error("replay read failed");
    const service = new ApplicationEventService({ latestEventSeq: () => 1, listEvents: () => { throw failure; } });
    const subscription = service.subscribe();
    await expect(subscription.stream[Symbol.asyncIterator]().next()).rejects.toBe(failure);
    expect(subscription.signal.aborted).toBe(true);
    expect(subscription.signal.reason).toBe(failure);
    expect(service.subscriberCount).toBe(0);
  });

  it.each(["replay read failed", undefined])("normalizes a non-Error history failure (%s) for the termination signal", async failure => {
    const service = new ApplicationEventService({ latestEventSeq: () => 1, listEvents: () => { throw failure; } });
    const subscription = service.subscribe();
    await expect(subscription.stream[Symbol.asyncIterator]().next()).rejects.toBe(failure);
    expect(subscription.signal.reason).toMatchObject({ name: "Error", message: "Application event stream failed" });
    expect(service.subscriberCount).toBe(0);
  });

  it("removes a subscription when reading its checkpoint fails", () => {
    let unavailable = false;
    const service = new ApplicationEventService({
      latestEventSeq: () => {
        if (unavailable) throw new Error("store unavailable");
        return 0;
      },
      listEvents: () => [],
    });
    unavailable = true;
    expect(() => service.subscribe()).toThrow("store unavailable");
    expect(service.subscriberCount).toBe(0);
  });

  it("delivers 10000 committed events on the original stream without reading ahead", async () => {
    const durable: SessionEventRecord[] = [];
    let reads = 0;
    const service = new ApplicationEventService({
      latestEventSeq: () => durable.at(-1)?.seq ?? 0,
      listEvents: ({ afterSeq = 0, limit } = {}) => {
        reads++;
        if (!limit || limit > 128) throw new Error("unbounded read");
        return durable.slice(afterSeq, afterSeq + limit);
      },
    });
    durable.push(event(1));
    service.broadcastSince(0);
    expect(reads).toBe(0);
    const slow = service.subscribe();
    const iterator = slow.stream[Symbol.asyncIterator]();
    expect((await iterator.next()).value?.seq).toBe(1);
    for (let seq = 2; seq <= 10000; seq++) {
      durable.push(event(seq));
      service.broadcastSince(seq - 1);
    }
    expect(reads).toBe(1);
    expect(slow.signal.aborted).toBe(false);
    const received: number[] = [];
    for (let i = 2; i <= 10000; i++) received.push((await iterator.next()).value.seq);
    expect(received).toEqual(Array.from({ length: 9999 }, (_, index) => index + 2));
    expect(reads).toBe(1 + Math.ceil(9999 / 128));
    await iterator.return?.();
    expect(service.subscriberCount).toBe(0);
  });

  it("merges transient output with partial durable pages, including a commit during replay", async () => {
    const durable: SessionEventRecord[] = [];
    const service = new ApplicationEventService({
      latestEventSeq: () => durable.at(-1)?.seq ?? 0,
      listEvents: ({ afterSeq = 0, limit } = {}) => durable.filter(item => item.seq > afterSeq).slice(0, limit),
    });
    const iterator = service.subscribe().stream[Symbol.asyncIterator]();
    const next = iterator.next();
    for (let seq = 1; seq <= 260; seq++) {
      if (seq === 3 || seq === 130 || seq === 259) {
        service.broadcastEvent({ ...event(seq), type: "session.message.part.delta" });
      } else durable.push(event(seq));
    }
    service.broadcastSince(0);
    expect((await next).value.seq).toBe(1);
    durable.push(event(265));
    service.broadcastSince(260);
    service.broadcastSince(0);
    const seqs = [];
    for (let seq = 2; seq <= 260; seq++) seqs.push((await iterator.next()).value.seq);
    expect(seqs).toEqual(Array.from({ length: 259 }, (_, i) => i + 2));
    expect((await iterator.next()).value.seq).toBe(265);
    await iterator.return?.();
  });

  it("wakes after empty filtered pages and does not miss publication during a store read", async () => {
    let latest = 1;
    const service = new ApplicationEventService({
      latestEventSeq: () => latest,
      listEvents: ({ afterSeq } = {}) => {
        if (afterSeq === 0) {
          latest = 8;
          service.broadcastSince(1);
          return [];
        }
        return [event(8)];
      },
    });
    const iterator = service.subscribe({ sessionId: "s1" }).stream[Symbol.asyncIterator]();
    expect((await iterator.next()).value.seq).toBe(8);
    await iterator.return?.();
  });

  it("pages history only on demand and stops replay at its checkpoint", async () => {
    const durable = Array.from({ length: 1000 }, (_, index) => event(index + 1));
    let reads = 0;
    const service = new ApplicationEventService({
      latestEventSeq: () => durable.at(-1)?.seq ?? 0,
      listEvents: ({ afterSeq = 0, limit } = {}) => {
        if (limit === undefined || limit > 128) throw new Error("unbounded history read");
        reads++;
        return durable.filter(item => item.seq > afterSeq).slice(0, limit);
      },
    });
    const subscription = service.subscribe();
    expect(reads).toBe(0);
    const iterator = subscription.stream[Symbol.asyncIterator]();
    expect((await iterator.next()).value?.seq).toBe(1);
    expect(reads).toBe(1);
    durable.push(event(1001)); service.broadcastSince(1000);
    for (let seq = 2; seq <= 1001; seq++) expect((await iterator.next()).value?.seq).toBe(seq);
    await iterator.return?.();
    expect(service.subscriberCount).toBe(0);
  });

  it("cleans up cancellation before iteration starts", () => {
    const abort = new AbortController();
    const service = new ApplicationEventService({ latestEventSeq: () => 0, listEvents: () => [] });
    service.subscribe({ signal: abort.signal });
    abort.abort();
    expect(service.subscriberCount).toBe(0);
  });

  it("releases an iterator returned before its first read or during an idle read", async () => {
    const service = new ApplicationEventService({ latestEventSeq: () => 0, listEvents: () => [] });
    try {
      const unopened = service.subscribe().stream[Symbol.asyncIterator]();
      await unopened.return?.();
      expect(service.subscriberCount).toBe(0);
      const waiting = service.subscribe().stream[Symbol.asyncIterator]();
      const next = waiting.next();
      const closed = waiting.return?.();
      expect(service.subscriberCount).toBe(0);
      expect((await next).done).toBe(true);
      await closed;
    } finally { service.close(); }
  });

  it("keeps a fast raw subscription live when another loses transient-only output", async () => {
    const service = new ApplicationEventService({ latestEventSeq: () => 0, listEvents: () => [] });
    const slow = service.subscribe();
    const fast = service.subscribe().stream[Symbol.asyncIterator]();
    for (let seq = 1; seq <= 10000; seq++) {
      service.broadcastEvent({ ...event(seq), type: "session.message.part.delta" });
      expect((await fast.next()).value?.seq).toBe(seq);
    }
    expect(slow.signal.aborted).toBe(true);
    expect(service.subscriberCount).toBe(1);
    await fast.return?.();
  });

  it("先重放游标后的持久事件，再继续输出实时事件", async () => {
    const durable = [event(1), event(2)];
    const service = new ApplicationEventService({
      latestEventSeq: () => durable.at(-1)?.seq ?? 0,
      listEvents: ({ afterSeq = 0, sessionId } = {}) =>
        durable.filter(
          (item) =>
            item.seq > afterSeq && (!sessionId || item.sessionId === sessionId),
        ),
    } as any);
    const subscription = service.subscribe({ after: 1, sessionId: "s1" });
    const iterator = subscription.stream[Symbol.asyncIterator]();

    expect(subscription.snapshotCursor).toBe(2);
    await expect(iterator.next()).resolves.toMatchObject({
      value: { seq: 2 },
      done: false,
    });

    const live = event(3);
    durable.push(live);
    service.broadcastEvent(live);
    await expect(iterator.next()).resolves.toMatchObject({
      value: { seq: 3 },
      done: false,
    });

    await iterator.return?.();
    expect(service.subscriberCount).toBe(0);
  });

  it("按 session 过滤，并在取消后清理订阅", async () => {
    const controller = new AbortController();
    const service = new ApplicationEventService({
      latestEventSeq: () => 0,
      listEvents: () => [],
    } as any);
    const iterator = service
      .subscribe({ sessionId: "s1", signal: controller.signal })
      .stream[Symbol.asyncIterator]();
    const next = iterator.next();

    service.broadcastEvent(event(1, "s2"));
    controller.abort();

    await expect(next).resolves.toEqual({ value: undefined, done: true });
    expect(service.subscriberCount).toBe(0);
  });

  it("支持查询历史事件并正确暴露最新游标", () => {
    const durable = [event(10), event(11), event(12)];
    const service = new ApplicationEventService({
      latestEventSeq: () => 12,
      listEvents: (options) =>
        durable.filter((e) => (options?.afterSeq !== undefined ? e.seq > options.afterSeq : true)),
    } as any);

    expect(service.list({ afterSeq: 10 })).toEqual([event(11), event(12)]);
    const subscription = service.subscribe();
    expect(subscription.snapshotCursor).toBe(12);
  });

  it("已中止的 signal 立即终止订阅", async () => {
    const controller = new AbortController();
    controller.abort();
    const service = new ApplicationEventService({
      latestEventSeq: () => 0,
      listEvents: () => [],
    } as any);

    const subscription = service.subscribe({ signal: controller.signal });
    const iterator = subscription.stream[Symbol.asyncIterator]();
    const result = await iterator.next();
    expect(result).toEqual({ value: undefined, done: true });
    expect(service.subscriberCount).toBe(0);
  });
});
