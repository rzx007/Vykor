import { describe, expect, it, vi } from "vitest";
import { ApplicationEventService } from "../../../application/events/application-event-service.js";
import { HttpEventHub } from "../events.js";

describe("HTTP event backpressure", () => {
  it("preserves a history read failure instead of closing the HTTP stream normally", async () => {
    const failure = new Error("replay read failed");
    const events = new ApplicationEventService({ latestEventSeq: () => 1, listEvents: () => { throw failure; } });
    const hub = new HttpEventHub(events);
    try {
      const response = await hub.createRoutes().request("/stream");
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(": connected\n\n");
      await expect(reader.read()).rejects.toBe(failure);
      expect(events.subscriberCount).toBe(0);
      expect(hub.clientCount).toBe(0);
    } finally { hub.closeClients(); events.close(); }
  });

  it.each(["replay read failed", undefined])("reports a non-Error history failure (%s) instead of closing normally", async failure => {
    const events = new ApplicationEventService({ latestEventSeq: () => 1, listEvents: () => { throw failure; } });
    const hub = new HttpEventHub(events);
    try {
      const response = await hub.createRoutes().request("/stream");
      const reader = response.body!.getReader();
      await reader.read();
      await expect(reader.read()).rejects.toMatchObject({ name: "Error", message: "Application event stream failed" });
      expect(events.subscriberCount).toBe(0);
      expect(hub.clientCount).toBe(0);
    } finally { hub.closeClients(); events.close(); }
  });

  it("keeps a single completion handler on an event wait across idle heartbeats", async () => {
    vi.useFakeTimers();
    const events = new ApplicationEventService({ latestEventSeq: () => 0, listEvents: () => [] });
    const subscribe = events.subscribe.bind(events);
    let completionHandlers = 0;
    // Keep the real subscription and cancellation, observing only registrations on its next promise.
    vi.spyOn(events, "subscribe").mockImplementation(options => {
      const subscription = subscribe(options);
      const iterator = subscription.stream[Symbol.asyncIterator]();
      return { ...subscription, stream: { [Symbol.asyncIterator]: () => ({
        next: () => {
          const pending = iterator.next();
          const then = pending.then.bind(pending);
          pending.then = (fulfilled, rejected) => {
            completionHandlers++;
            return then(fulfilled, rejected);
          };
          return pending;
        },
      }) } };
    });
    const hub = new HttpEventHub(events);
    try {
      const response = await hub.createRoutes().request("/stream");
      const reader = response.body!.getReader();
      await reader.read();
      for (let count = 0; count < 100; count++) {
        const heartbeat = reader.read();
        await vi.advanceTimersByTimeAsync(15_000);
        expect(new TextDecoder().decode((await heartbeat).value)).toBe(": keepalive\n\n");
      }
      expect(completionHandlers).toBe(1);
      const waiting = reader.read();
      await reader.cancel();
      expect(await waiting).toEqual({ done: true, value: undefined });
      expect(events.subscriberCount).toBe(0);
      expect(hub.clientCount).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally { hub.closeClients(); events.close(); vi.restoreAllMocks(); vi.useRealTimers(); }
  });

  it("sends idle heartbeats only for pending reads and stops timers on cancellation", async () => {
    vi.useFakeTimers();
    const events = new ApplicationEventService({ latestEventSeq: () => 0, listEvents: () => [] });
    const hub = new HttpEventHub(events);
    try {
      const response = await hub.createRoutes().request("/stream");
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(": connected\n\n");
      const heartbeat = reader.read();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(new TextDecoder().decode((await heartbeat).value)).toBe(": keepalive\n\n");
      await vi.advanceTimersByTimeAsync(150_000);
      expect(vi.getTimerCount()).toBe(0);
      const next = reader.read();
      events.broadcastEvent({ id: "e1", seq: 1, schemaVersion: 1, type: "session.updated", payload: {}, createdAt: 1 });
      expect(new TextDecoder().decode((await next).value)).toContain("id: 1\n");
      const waiting = reader.read();
      await reader.cancel();
      await waiting;
      expect(events.subscriberCount).toBe(0);
      expect(hub.clientCount).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally { hub.closeClients(); events.close(); vi.useRealTimers(); }
  });

  it("fails only the unread raw stream when transient output is evicted", async () => {
    const events = new ApplicationEventService({ latestEventSeq: () => 0, listEvents: () => [] });
    const hub = new HttpEventHub(events);
    const routes = hub.createRoutes();
    const unread = await routes.request("/stream");
    const reader = (await routes.request("/stream")).body!.getReader();
    try {
      await reader.read();
      for (let seq = 1; seq <= 10_000; seq++) {
        const next = reader.read();
        events.broadcastEvent({ id: `e${seq}`, seq, schemaVersion: 1, type: "session.message.part.delta", payload: {}, createdAt: seq }, "transient");
        expect(new TextDecoder().decode((await next).value)).toContain(`id: ${seq}\n`);
      }
      await expect(unread.body!.getReader().read()).rejects.toMatchObject({ lastConsumedCursor: 0 });
      expect(hub.clientCount).toBe(1);
      await reader.cancel();
      expect(events.subscriberCount).toBe(0);
      expect(hub.clientCount).toBe(0);
    } finally { hub.closeClients(); events.close(); }
  });

  it("cancels a body that was never read", async () => {
    const events = new ApplicationEventService({ latestEventSeq: () => 0, listEvents: () => [] });
    const hub = new HttpEventHub(events);
    const response = await hub.createRoutes().request("/stream");
    await response.body!.cancel();
    expect(events.subscriberCount).toBe(0);
    expect(hub.clientCount).toBe(0);
  });

  it("catches up a slow reader and releases only the stalled connection", async () => {
    vi.useFakeTimers();
    const durable: import("@vykor/protocol").SessionEventRecord[] = [];
    const events = new ApplicationEventService({
      latestEventSeq: () => durable.length,
      listEvents: ({ afterSeq = 0, limit = 128 } = {}) => durable.slice(afterSeq, afterSeq + limit),
    });
    const hub = new HttpEventHub(events);
    const stalled = await hub.createRoutes().request("/stream");
    const unread = await hub.createRoutes().request("/stream");
    const reading = await hub.createRoutes().request("/stream");
    const reader = reading.body!.getReader();
    await reader.read();
    try {
      for (let seq = 1; seq <= 2000; seq++) {
        const next = reader.read();
        durable.push({ id: `e${seq}`, seq, schemaVersion: 1, type: "session.updated", payload: {}, createdAt: seq });
        events.broadcastSince(seq - 1);
        expect(new TextDecoder().decode((await next).value)).toContain(`id: ${seq}\n`);
      }
      expect(hub.clientCount).toBe(3);
      await vi.advanceTimersByTimeAsync(40_000);
      const delayed = unread.body!.getReader();
      await delayed.read();
      for (let seq = 1; seq <= 2000; seq++) {
        expect(new TextDecoder().decode((await delayed.read()).value)).toContain(`id: ${seq}\n`);
        if (seq === 1) await vi.advanceTimersByTimeAsync(21_000);
      }
      await expect(stalled.body!.getReader().read()).rejects.toMatchObject({ lastConsumedCursor: 0 });
      expect(hub.clientCount).toBe(2);
      await delayed.cancel();
      await reader.cancel();
      expect(vi.getTimerCount()).toBe(0);
    } finally { hub.closeClients(); events.close(); vi.useRealTimers(); }
  });

  it("requests one scoped snapshot without an SSE id, then continues on the same connection", async () => {
    let latest = 0;
    const events = new ApplicationEventService({ latestEventSeq: () => latest, listEvents: () => [] });
    const hub = new HttpEventHub(events);
    const open = async (id: string) => {
      const response = await hub.createRoutes().request(`/stream?sessionId=${id}&cursor=0&recovery=snapshot-v1`);
      const reader = response.body!.getReader();
      await reader.read();
      return async () => new TextDecoder().decode((await reader.read()).value);
    };
    const send = (sessionId: string) => {
      const seq = ++latest;
      events.broadcastEvent({ id: `e${seq}`, seq, sessionId, schemaVersion: 1,
        type: "session.message.part.delta", payload: { delta: "a" }, createdAt: seq });
    };
    try {
      const slow = await open("s");
      const other = await open("other");
      for (let i = 0; i < 2000; i++) send("s");
      const late = await open("s");
      for (const read of [slow, late]) {
        const frame = await read();
        expect(frame).toMatch(/^event: resync_required\ndata: /);
        expect(frame).not.toContain("id:");
        const { sessionId, through } = JSON.parse(frame.split("data: ")[1]!);
        expect(sessionId).toBe("s");
        expect(through).toBeGreaterThan(0);
        expect(through).toBeLessThanOrEqual(2000);
        for (let seq = through + 1; seq <= 2000; seq++) expect(await read()).toContain(`id: ${seq}\n`);
      }
      send("other");
      send("s");
      expect(await other()).toContain("id: 2001\n");
      expect(await slow()).toContain("id: 2002\n");
      expect(await late()).toContain("id: 2002\n");
    } finally { hub.closeClients(); events.close(); }
  });
});
