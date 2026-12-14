import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER, type SessionEventRecord } from "@vykor/protocol";
import { VykorHttpServer } from "../server.js";

async function withServer(test: (fixture: {
  server: VykorHttpServer;
  ordinary: string;
  call(path: string, token?: string, init?: RequestInit): Promise<Response>;
}) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "vykor-session-event-access-"));
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token: "instance", logger: () => {} });
  const { url } = await server.listen();
  const call = (path: string, token = "instance", init: RequestInit = {}) => fetch(url + path, {
    ...init, headers: { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
      authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers },
  });
  try {
    for (const id of ["a", "b"]) {
      const cwd = join(root, id);
      mkdirSync(cwd);
      const project = await server.application.projects.inspect(cwd);
      server.store.sessions.create({ id, cwd, projectId: project.id, model: "test" });
    }
    server.store.sessions.create({ id: "a-child", cwd: join(root, "a"), parentId: "a", model: "test" });
    const grantResponse = await call("/session-access", "instance", { method: "POST",
      body: JSON.stringify({ projectIds: [server.store.sessions.get("a")!.projectId] }) });
    expect(grantResponse.status).toBe(201);
    const { token } = await grantResponse.json() as { token: string };
    await test({ server, ordinary: token, call });
  } finally { await server.close(); rmSync(root, { recursive: true, force: true }); }
}

function scheduledReply(server: VykorHttpServer) {
  server.store.schedules.createTask({ id: "b-task", name: "private B task", prompt: "B private prompt",
    recurrence: "2030-01-01T00:00:00.000Z", recurrenceFormat: "once", timezone: "UTC",
    destination: "chat", sessionId: "b" });
  server.store.schedules.createRun({ id: "b-run", taskId: "b-task", cause: "manual", scheduledFor: 100 });
  server.store.schedules.updateRun("b-run", { status: "succeeded", summary: "B PRIVATE ASSISTANT REPLY" });
}

async function through(response: Response, seq?: number): Promise<SessionEventRecord[]> {
  expect(response.status).toBe(200);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  const events: SessionEventRecord[] = [];
  let pending = "";
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      pending += next.value;
      let boundary: number;
      while ((boundary = pending.indexOf("\n\n")) >= 0) {
        const frame = pending.slice(0, boundary);
        pending = pending.slice(boundary + 2);
        const data = frame.split("\n").find(line => line.startsWith("data: "));
        if (!data) continue;
        const event = JSON.parse(data.slice(6)) as SessionEventRecord;
        events.push(event);
        if (event.seq === seq) return events;
      }
    }
    return events;
  } finally { await reader.cancel(); }
}

it("filters ordinary HTTP history before its limit and preserves native global visibility", async () => {
  await withServer(async ({ server, ordinary, call }) => {
    expect(await (await call("/sessions/a/state", ordinary)).json()).toMatchObject({
      libraryID: server.store.libraryId, session: { id: "a" },
    });
    const wrongLibrary = await call("/events/stream?sessionId=a&recovery=snapshot-v1&libraryID=other", ordinary);
    try { expect(wrongLibrary.status).toBe(409); }
    finally { await wrongLibrary.body?.cancel(); }
    expect((await call("/events?sessionId=a&libraryID=other", ordinary)).status).toBe(409);
    const before = server.store.conversations.latestEventSeq();
    scheduledReply(server);
    for (let index = 1; index <= 260; index++)
      server.store.conversations.appendEvent({ type: "scheduled.task.deleted", payload: { taskId: `history-${index}` } });
    server.store.conversations.appendEvent({ type: "session.updated", sessionId: "b", payload: { session: server.store.sessions.get("b")! } });
    const own = server.store.conversations.appendEvent({ type: "session.updated", sessionId: "a", payload: { session: server.store.sessions.get("a")! } });
    const path = `/events?sessionId=a&cursor=${before}`;
    const history = await (await call(path + "&limit=1", ordinary)).json() as { events: SessionEventRecord[] };
    expect(history.events).toEqual([own]);
    expect(await (await call(path, ordinary)).json()).toEqual({ events: [own] });
    const native = await (await call(path)).json() as { events: SessionEventRecord[] };
    expect(native.events.some(event => event.type === "scheduled.run.updated"
      && JSON.stringify(event.payload).includes("B PRIVATE ASSISTANT REPLY"))).toBe(true);
    expect(native.events.at(-1)).toEqual(own);
  });
});

it("filters ordinary SSE replay across multiple pages of global events", async () => {
  await withServer(async ({ server, ordinary, call }) => {
    const before = server.store.conversations.latestEventSeq();
    scheduledReply(server);
    for (let index = 1; index <= 260; index++)
      server.store.conversations.appendEvent({ type: "scheduled.task.deleted", payload: { taskId: `replay-${index}` } });
    const own = server.store.conversations.appendEvent({ type: "session.updated", sessionId: "a", payload: { session: server.store.sessions.get("a")! } });
    expect(await through(await call(`/events/stream?sessionId=a&cursor=${before}`, ordinary), own.seq)).toEqual([own]);
    const native = await through(await call(`/events/stream?sessionId=a&cursor=${before}`), own.seq);
    expect(native.some(event => event.type === "scheduled.run.updated"
      && JSON.stringify(event.payload).includes("B PRIVATE ASSISTANT REPLY"))).toBe(true);
    expect(native.at(-1)).toEqual(own);
  });
});

it("filters ordinary live SSE before buffering an unrelated global burst", async () => {
  await withServer(async ({ server, ordinary, call }) => {
    scheduledReply(server);
    const checkpoint = server.store.conversations.latestEventSeq();
    const live = await call(`/events/stream?sessionId=a&cursor=${checkpoint}`, ordinary);
    for (let index = 1; index <= 260; index++)
      server.store.conversations.appendEvent({ type: "scheduled.task.deleted", payload: { taskId: `live-${index}` } });
    server.store.schedules.updateRun("b-run", { summary: "B PRIVATE LIVE REPLY" });
    const fence = server.store.conversations.appendEvent({ type: "session.updated", sessionId: "a", payload: { session: server.store.sessions.get("a")! } });
    server.application.events.broadcastSince(checkpoint);
    // The ordinary subscriber must survive a burst larger than the live queue, even before reading it.
    expect(await through(live, fence.seq)).toEqual([fence]);
  });
});

it("delivers closing and deletion only for the requested session on an authorized ordinary SSE connection", async () => {
  await withServer(async ({ server, ordinary, call }) => {
    const before = server.store.conversations.latestEventSeq();
    const live = await call(`/events/stream?sessionId=a&cursor=${before}`, ordinary);
    const [received, deleted] = await Promise.all([
      through(live),
      call("/sessions/a/hard", "instance", { method: "DELETE" }),
    ]);
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ deletedSessionIds: ["a", "a-child"] });
    expect(received).toMatchObject([
      { type: "session.closing", sessionId: "a", payload: { sessionId: "a" } },
      { type: "session.deleted", payload: { sessionIds: ["a"] } },
    ]);
    expect(JSON.stringify(received)).not.toContain("a-child");
    expect((await call("/events?sessionId=a", ordinary)).status).toBe(403);
  });
});
