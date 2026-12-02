import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { VykorHttpServer } from "../server.js";

it("scopes list, project metadata and search before limiting, and fails closed", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-scoped-sessions-"));
  const origin = "http://127.0.0.1:44100";
  const instanceToken = "vks1_custom-instance";
  const server = new VykorHttpServer({
    storePath: join(root, "sessions.db"), token: instanceToken, allowedOrigins: [origin], logger: () => {},
    settings: { model: "test", apiFormat: "openai", maxTurns: 5, permission: { mode: "default" },
      agentEnvironment: { kind: "native" }, sandbox: { enabled: false } },
  });
  const { url } = await server.listen();
  const call = (path: string, token?: string, init: RequestInit = {}) => fetch(url + path, {
    ...init,
    headers: { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
      ...(token ? { authorization: `Bearer ${token}` } : {}), ...init.headers },
  });
  try {
    const pathA = join(root, "a");
    const pathB = join(root, "b");
    const worktree = join(pathA, "worktree");
    mkdirSync(pathA); mkdirSync(pathB); mkdirSync(worktree);
    writeFileSync(join(pathA, "same.txt"), "project version");
    writeFileSync(join(worktree, "same.txt"), "worktree version");
    const a = await server.application.projects.inspect(pathA);
    const b = await server.application.projects.inspect(pathB);
    server.store.sessions.create({ id: "a-active", cwd: worktree, projectId: a.id, model: "test",
      metadata: { runtime: { model: "test" } } });
    server.store.sessions.create({ id: "a-archived", cwd: pathA, projectId: a.id, model: "test" });
    server.store.sessions.archive("a-archived");
    server.store.sessions.create({ id: "a-memory", cwd: pathA, projectId: a.id, model: "test", storage: "memory" });
    for (let n = 0; n < 401; n++) server.store.sessions.create({ id: `b-${n}`, cwd: pathB, projectId: b.id, model: "test" });
    const messageIds: Record<string, string> = {};
    for (const id of ["a-active", "a-memory", "b-400"]) {
      const message = server.store.conversations.createMessage({ sessionId: id, role: "user" });
      messageIds[id] = message.id;
      server.store.conversations.upsertMessagePart({
        id: `part-${id}`, sessionId: id, messageId: message.id, type: "text", status: "completed", text: "matching fixture",
      });
    }
    const grantInput = { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectIds: [a.id], origin }) };
    expect((await call("/session-access", instanceToken, { ...grantInput, headers: { ...grantInput.headers, origin } })).status).toBe(403);
    const response = await call("/session-access", instanceToken, grantInput);
    expect(response.status).toBe(201);
    const grant = await response.json() as { token: string; id: string; expiresAt: number };
    expect((await call("/session-access", instanceToken)).status).toBe(204);
    const browser = { headers: { origin } };
    expect((await call("/session-sidebar/library")).status).toBe(401);
    expect(await (await call("/session-sidebar/library", grant.token, browser)).json()).toMatchObject({ id: expect.any(String) });
    for (const path of ["/sessions/a-active/state", "/events?sessionId=a-active"]) {
      expect((await call(path, grant.token, browser)).status, path).toBe(200);
    }
    const ownPart = await call(`/sessions/a-active/messages/${messageIds["a-active"]}/parts/part-a-active`, grant.token, browser);
    expect(await ownPart.json()).toMatchObject({ part: { id: "part-a-active", text: "matching fixture" } });
    expect((await call(`/sessions/a-active/messages/${messageIds["b-400"]}/parts/part-b-400`, grant.token, browser)).status).toBe(404);
    for (const path of ["/sessions/b-400/state", "/sessions/b-400/messages/m/parts/p",
      "/events?sessionId=b-400", "/events/stream?sessionId=b-400", "/events/stream"]) {
      expect((await call(path, grant.token, browser)).status, path).toBe(403);
    }
    expect((await call("/health")).status).toBe(200);
    expect((await call("/sessions")).status).toBe(401);
    expect((await call("/sessions", "wrong")).status).toBe(401);
    const preflight = await fetch(url + "/sessions", { method: "OPTIONS", headers: {
      origin, "access-control-request-method": "GET", "access-control-request-headers": `authorization,${PROTOCOL_VERSION_HEADER}`,
    } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-headers")).toContain(PROTOCOL_VERSION_HEADER);
    const list = await call("/sessions?limit=400&includeArchived=true", grant.token, browser);
    expect(list.headers.get("access-control-allow-origin")).toBe(origin);
    expect((await list.json() as { sessions: { id: string }[] }).sessions.map(session => session.id).sort()).toEqual(["a-active", "a-archived"]);
    expect(await (await call("/session-sidebar/projects", grant.token, browser)).json()).toMatchObject({ projects: [{ id: a.id }] });
    expect(await (await call("/sessions/a-active/files", grant.token, browser)).json()).toMatchObject({
      entries: [{ name: "same.txt", path: "same.txt" }],
    });
    const text = await call("/sessions/a-active/files/text?path=same.txt&maxBytes=8", grant.token, browser);
    if (process.platform === "win32" || process.platform === "linux") {
      expect(await text.json()).toMatchObject({ content: "worktree", truncated: true });
    } else {
      expect(text.status).toBe(501);
    }
    expect((await call("/sessions/a-active/files/text?path=../same.txt", grant.token, browser)).status).toBe(400);
    expect((await call("/sessions/b-400/files", grant.token, browser)).status).toBe(403);
    expect((await call("/sessions/a-active/files/stat?path=.", grant.token, browser)).status).toBe(403);
    const match = await (await call("/sessions/search?query=matching&limit=1", grant.token, browser)).json() as {
      results: { session: { id: string } }[];
    };
    expect(match.results.map(result => result.session.id)).toEqual(["a-active"]);
    expect((await call("/sessions", grant.token, { headers: { origin: "null" } })).status).toBe(403);
    expect((await call("/sessions", grant.token)).status).toBe(403);
    for (const path of ["/projects", "/settings", "/sessions/a-active", "/events", "/browser-host/connect", "/computer-host"]) {
      expect((await call(path, grant.token)).status, path).toBe(403);
    }
    expect((await call("/sessions", grant.token, { method: "POST" })).status).toBe(403);
    expect((await call("/session-access", grant.token, { ...grantInput, headers: { ...grantInput.headers, origin } })).status).toBe(403);
    const now = vi.spyOn(Date, "now").mockReturnValue(grant.expiresAt);
    try { expect((await call("/sessions", grant.token, browser)).status).toBe(401); }
    finally { now.mockRestore(); }
    const fresh = await (await call("/session-access", instanceToken, { ...grantInput,
      body: JSON.stringify({ projectIds: [a.id] }) })).json() as typeof grant;
    for (const path of ["/browser-host/stream", "/computer-host/stream"]) {
      expect((await call(path, fresh.token)).status, path).toBe(403);
    }
    for (const path of ["/schedules/status", "/schedules/tasks", "/schedules/runs?unread=false"]) {
      expect((await call(path, instanceToken)).status, path).toBe(200);
      expect((await call(path, fresh.token)).status, path).toBe(403);
      expect((await call(path, grant.token, browser)).status, path).toBe(403);
    }
    expect((await call("/schedules/tasks", fresh.token, { method: "POST" })).status).toBe(403);
    const runRequest = { requestId: "forbidden", libraryID: server.store.libraryId };
    expect((await call("/schedules/tasks/private/run", fresh.token, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(runRequest),
    })).status).toBe(403);
    expect((await call(`/schedules/tasks/private/run-requests/${runRequest.requestId}?libraryID=${runRequest.libraryID}`, fresh.token)).status).toBe(403);
    const stream = await call("/events/stream?sessionId=a-active&cursor=999999", fresh.token);
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(": connected");
    expect((await call(`/session-access/${fresh.id}`, instanceToken, { method: "DELETE" })).status).toBe(204);
    expect((await reader.read()).done).toBe(true);
    expect((await call("/sessions", fresh.token)).status).toBe(401);
    const expiring = await (await call("/session-access", instanceToken, { ...grantInput,
      body: JSON.stringify({ projectIds: [a.id], ttlSeconds: 1 }) })).json() as typeof grant;
    const expiringStream = await call("/events/stream?sessionId=a-active&cursor=999999", expiring.token);
    const expiringReader = expiringStream.body!.getReader();
    expect(new TextDecoder().decode((await expiringReader.read()).value)).toContain(": connected");
    expect((await expiringReader.read()).done).toBe(true);
    expect((await call("/sessions/a-active/state", expiring.token)).status).toBe(401);

    const currentDesktop = await (await call("/session-access", instanceToken, {
      ...grantInput, body: JSON.stringify({ allRegisteredProjects: true, includeUnassigned: true, origin }),
    })).json() as typeof grant;
    const conflicting = await call("/session-access", instanceToken, {
      ...grantInput, body: JSON.stringify({ allRegisteredProjects: true, projectIds: [a.id], origin }),
    });
    const pathNew = join(root, "new");
    mkdirSync(pathNew);
    const registration = await call("/projects/inspect", instanceToken, {
      ...grantInput, body: JSON.stringify({ path: pathNew }),
    });
    expect(registration.ok).toBe(true);
    const { project: newProject } = await registration.json() as { project: { id: string } };
    const newSession = server.store.sessions.create({ id: "new-session", cwd: pathNew, projectId: newProject.id, model: "test" });
    const message = server.store.conversations.createMessage({ sessionId: newSession.id, role: "user" });
    server.store.conversations.upsertMessagePart({
      id: "new-part", sessionId: newSession.id, messageId: message.id, type: "text", status: "completed", text: "new-registration fixture",
    });

    expect(await (await call("/session-sidebar/projects", currentDesktop.token, browser)).json())
      .toMatchObject({ projects: expect.arrayContaining([{ ...newProject }]) });
    expect(await (await call("/sessions?cwd=" + encodeURIComponent(pathNew), currentDesktop.token, browser)).json())
      .toMatchObject({ sessions: [{ id: newSession.id }] });
    expect(await (await call("/sessions/search?query=new-registration", currentDesktop.token, browser)).json())
      .toMatchObject({ results: [{ session: { id: newSession.id } }] });
    expect(conflicting.status).toBe(400);
    expect(await (await call("/session-sidebar/projects", grant.token, browser)).json())
      .toMatchObject({ projects: [{ id: a.id }] });
    const fixedList = await (await call("/sessions?includeArchived=true", grant.token, browser)).json() as {
      sessions: { id: string }[];
    };
    expect(fixedList.sessions.map(session => session.id).sort()).toEqual(["a-active", "a-archived"]);
    expect(await (await call("/sessions/search?query=new-registration", grant.token, browser)).json())
      .toEqual({ results: [] });
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("requires reauthorization after restart and distinguishes databases served at the same address", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-session-library-"));
  const instanceToken = "identity-fixture";
  let server: VykorHttpServer | undefined;
  let port = 0;
  async function start(file: string) {
    server = new VykorHttpServer({ storePath: join(root, file), token: instanceToken, logger: () => {} });
    const endpoint = await server.listen({ port });
    port = endpoint.port;
    return (path: string, token: string, init: RequestInit = {}) => fetch(endpoint.url + path, {
      ...init,
      headers: {
        [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
    });
  }
  async function grant(call: Awaited<ReturnType<typeof start>>): Promise<string> {
    const result = await call("/session-access", instanceToken, { method: "POST", body: "{}" });
    expect(result.status).toBe(201);
    return (await result.json() as { token: string }).token;
  }
  async function close() {
    await server?.close();
    server = undefined;
  }
  try {
    const first = await start("first.db");
    const old = await grant(first);
    const identity = await (await first("/session-sidebar/library", old)).json();
    await close();
    const restarted = await start("first.db");
    expect((await restarted("/session-sidebar/library", old)).status).toBe(401);
    expect(await (await restarted("/session-sidebar/library", await grant(restarted))).json()).toEqual(identity);
    await close();
    const replaced = await start("second.db");
    expect(await (await replaced("/session-sidebar/library", await grant(replaced))).json()).not.toEqual(identity);
  } finally {
    await close();
    rmSync(root, { recursive: true, force: true });
  }
});
