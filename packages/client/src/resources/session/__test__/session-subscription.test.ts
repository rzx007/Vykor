import { expect, it, vi } from "vitest";
import { CURRENT_PROTOCOL_VERSION, VykorClient } from "../../../index.js";

it.each([503, 403])("recovers a retryable first snapshot failure and stops on a permanent one (%s)", async status => {
  const session = { id: "s1", cwd: "/repo", title: "Saved", model: "fixture", status: "idle",
    createdAt: 1, updatedAt: 1, metadata: {} };
  const snapshots = vi.fn()
    .mockImplementationOnce(() => Response.json({ error: "First snapshot failed" }, { status }))
    .mockImplementation(() => Response.json({ cursor: 1, session,
      messages: [], parts: [], inputs: [], runs: [], attempts: [], permissions: [], tasks: [] }));
  const client = new VykorClient({ baseUrl: "http://daemon.test", token: "vks1_" + "c".repeat(64),
    fetch: async input => {
      const path = new URL(String(input)).pathname;
      if (path === "/capabilities") return Response.json({ serverVersion: "fixture",
        protocol: { version: CURRENT_PROTOCOL_VERSION }, features: { scopedSessionReads: 2 } });
      if (path === "/session-sidebar/library") return Response.json({ id: "library" });
      expect(path).toBe("/sessions/s1/state");
      return snapshots();
    },
  });
  const updates = client.session.subscribe({ sessionID: "s1" })[Symbol.asyncIterator]();
  try {
    if (status === 503) {
      expect((await updates.next()).value).toMatchObject({ session: { id: "s1" }, status: "connected" });
      expect(snapshots).toHaveBeenCalledTimes(2);
    } else {
      await expect(updates.next()).rejects.toMatchObject({ status });
      expect(snapshots).toHaveBeenCalledOnce();
    }
  } finally {
    await updates.return?.();
  }
});

it("reports an observed session deletion instead of silently leaving its last view active", async () => {
  const session = { id: "s1", cwd: "/repo", title: "Saved", model: "fixture", status: "idle",
    createdAt: 1, updatedAt: 1, metadata: {} };
  const client = new VykorClient({ baseUrl: "http://daemon.test", token: "vks1_" + "c".repeat(64),
    fetch: async input => {
      const path = new URL(String(input)).pathname;
      if (path === "/capabilities") return Response.json({ serverVersion: "fixture",
        protocol: { version: CURRENT_PROTOCOL_VERSION }, features: { scopedSessionReads: 2 } });
      if (path === "/session-sidebar/library") return Response.json({ id: "library" });
      if (path === "/sessions/s1/state") return Response.json({ cursor: 1, session,
        messages: [], parts: [], inputs: [], runs: [], attempts: [], permissions: [], tasks: [] });
      expect(path).toBe("/events/stream");
      const event = { id: "deleted", seq: 2, schemaVersion: 1, type: "session.deleted",
        createdAt: 2, payload: { sessionIds: ["s1"] } };
      return new Response(`id: 2\nevent: session.deleted\ndata: ${JSON.stringify(event)}\n\n`);
    },
  });
  const updates = client.session.subscribe({ sessionID: "s1" })[Symbol.asyncIterator]();
  expect((await updates.next()).value).toMatchObject({ session: { id: "s1" }, status: "connected" });
  await expect(updates.next()).rejects.toMatchObject({ status: 404 });
});

it("keeps one scoped agent stream connected and appends only text beyond the replacement snapshot", async () => {
  const session = { id: "s1", cwd: "/repo", title: "Saved", model: "fixture", status: "running",
    createdAt: 1, updatedAt: 1, metadata: {} };
  const part = { id: "p1", sessionId: "s1", messageId: "m1", seq: 1, type: "text", status: "running",
    metadata: {}, createdAt: 1, updatedAt: 1 };
  const delta = (seq: number, text: string) => {
    const event = { id: `e${seq}`, seq, schemaVersion: 1, type: "session.message.part.delta",
      sessionId: "s1", createdAt: seq, payload: { sessionId: "s1", messageId: "m1", partId: "p1", field: "text", delta: text } };
    return `id: ${seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
  };
  const requests: URL[] = [];
  let snapshots = 0;
  const client = new VykorClient({
    baseUrl: "http://daemon.test", token: "vks1_" + "c".repeat(64),
    fetch: async input => {
      const url = new URL(String(input));
      if (url.pathname === "/capabilities") return Response.json({ serverVersion: "fixture",
        protocol: { version: CURRENT_PROTOCOL_VERSION }, features: { scopedSessionReads: 2, auxiliarySessions: 1 } });
      if (url.pathname === "/session-sidebar/library") return Response.json({ id: "library" });
      requests.push(url);
      if (url.pathname === "/sessions/s1/state") {
        const first = ++snapshots === 1;
        return Response.json({ libraryID: "library", cursor: first ? 1 : 5, session,
          parts: [{ ...part, text: first ? "A" : "ABCDE" }], messages: [], inputs: [], runs: [], attempts: [], permissions: [], tasks: [] });
      }
      if (url.pathname === "/events") return Response.json({ events: [] });
      return new Response('event: resync_required\ndata: {"sessionId":"s1","through":4}\n\n' + delta(5, "E") + delta(6, "F"));
    },
  });
  const iter = client.session.subscribe({ sessionID: "s1", agent: { parentSessionID: "parent", taskID: "task" } })[Symbol.asyncIterator]();
  try {
    expect((await iter.next()).value).toMatchObject({ cursor: 1, status: "connected", parts: [{ text: "A" }] });
    expect((await iter.next()).value).toMatchObject({ cursor: 5, status: "connected", parts: [{ text: "ABCDE" }] });
    expect((await iter.next()).value).toMatchObject({ cursor: 6, status: "connected", parts: [{ text: "ABCDEF" }] });
    expect(requests.map(url => url.pathname)).toEqual(["/sessions/s1/state", "/events/stream", "/sessions/s1/state", "/events"]);
    expect(Object.fromEntries(requests[3]!.searchParams)).toMatchObject({ libraryID: "library", sessionId: "s1", cursor: "1" });
    expect(requests[1]?.searchParams.get("recovery")).toBe("snapshot-v1");
    expect(requests[1]?.searchParams.get("libraryID")).toBe("library");
    for (const url of requests) expect(Object.fromEntries(url.searchParams)).toMatchObject({
      partView: "summary", agentParentId: "parent", agentTaskId: "task",
    });
  } finally {
    await iter.return?.();
  }
});

it.each([true, false])("checks the authenticated library before recovering a scoped stream (same library: %s)", async same => {
  const token = "vks1_" + "b".repeat(64);
  const session = {
    id: "s1", cwd: "/repo", title: "Saved", model: "fixture", status: "idle",
    createdAt: 1, updatedAt: 1, metadata: {},
  };
  const snapshot = (cursor: number) => ({
    cursor, session, messages: [], parts: [], inputs: [], runs: [], attempts: [], permissions: [], tasks: [],
  });
  const event = {
    id: "e2", seq: 2, schemaVersion: 1, type: "session.updated", sessionId: "s1", createdAt: 2,
    payload: { session: { ...session, title: "Changed between snapshot and stream" } },
  };
  let identities = 0;
  let snapshots = 0;
  const client = new VykorClient({
    baseUrl: "http://daemon.test", token,
    fetch: vi.fn(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/capabilities")
        return Response.json({ serverVersion: "fixture", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: { scopedSessionReads: 2 } });
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + token);
      expect(url.toString()).not.toContain(token);
      if (url.pathname === "/session-sidebar/library") {
        identities++;
        return Response.json({ id: identities === 1 || same ? "one" : "two" });
      }
      if (url.pathname === "/sessions/s1/state") return Response.json(snapshot(++snapshots === 1 ? 1 : 4));
      expect(url.pathname).toBe("/events/stream");
      expect(url.searchParams.get("sessionId")).toBe("s1");
      expect(url.searchParams.get("cursor")).toBe("1");
      const frame = `id: 2\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
      return new Response(frame + frame, { headers: { "content-type": "text/event-stream" } });
    }),
  });
  const abort = new AbortController();
  const iter = client.session.subscribe({ sessionID: session.id, signal: abort.signal })[Symbol.asyncIterator]();
  expect((await iter.next()).value).toMatchObject({ libraryID: "one", cursor: 1, status: "connected" });
  expect((await iter.next()).value).toMatchObject({ cursor: 2, session: { title: event.payload.session.title } });
  expect((await iter.next()).value).toMatchObject({ cursor: 2, status: "reconnecting" });
  if (same) {
    expect((await iter.next()).value).toMatchObject({ libraryID: "one", cursor: 4, status: "connected" });
    expect(snapshots).toBe(2);
  } else {
    await expect(iter.next()).rejects.toMatchObject({ status: 409 });
    expect(snapshots).toBe(1);
  }
  abort.abort();
  expect((await iter.next()).done).toBe(true);
});

it("stays reconnecting until the raw snapshot matches the session and observed cursor", async () => {
  const session = { id: "s1", cwd: "/repo", title: "Saved", model: "fixture", status: "idle",
    createdAt: 1, updatedAt: 1, metadata: {} };
  const snapshots = [
    { cursor: 1, session },
    { cursor: 10, session: { ...session, id: "different" } },
    { cursor: 1, session },
    { cursor: 2, session: { ...session, title: "Verified" } },
  ];
  const event = { id: "e2", seq: 2, schemaVersion: 1, type: "session.updated", sessionId: "s1",
    createdAt: 2, payload: { session: { ...session, title: "Live" } } };
  const stream = vi.fn(() => new Response(`data: ${JSON.stringify(event)}\n\n`));
  const client = new VykorClient({
    baseUrl: "http://daemon.test", token: "vks1_" + "c".repeat(64),
    fetch: async input => {
      const path = new URL(String(input)).pathname;
      if (path === "/capabilities") return Response.json({ serverVersion: "fixture",
        protocol: { version: CURRENT_PROTOCOL_VERSION }, features: { scopedSessionReads: 2 } });
      if (path === "/session-sidebar/library") return Response.json({ id: "same-library" });
      if (path === "/sessions/s1/state") return Response.json({ ...snapshots.shift(),
        messages: [], parts: [], inputs: [], runs: [], attempts: [], permissions: [], tasks: [] });
      expect(path).toBe("/events/stream");
      return stream();
    },
  });
  const iter = client.session.subscribe({ sessionID: "s1" })[Symbol.asyncIterator]();
  try {
    expect((await iter.next()).value).toMatchObject({ cursor: 1, status: "connected" });
    expect((await iter.next()).value).toMatchObject({ cursor: 2, session: { title: "Live" } });
    for (let i = 0; i < 3; i++) {
      expect((await iter.next()).value).toMatchObject({ cursor: 2, status: "reconnecting", session: { title: "Live" } });
    }
    expect(stream).toHaveBeenCalledOnce();
    expect((await iter.next()).value).toMatchObject({ cursor: 2, status: "connected", session: { title: "Verified" } });
  } finally {
    await iter.return?.();
  }
});
