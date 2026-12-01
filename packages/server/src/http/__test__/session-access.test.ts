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
    for (const id of ["a-active", "a-memory", "b-400"]) {
      const message = server.store.conversations.createMessage({ sessionId: id, role: "user" });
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
    const now = vi.spyOn(Date, "now").mockReturnValue(grant.expiresAt);
    try { expect((await call("/sessions", grant.token, browser)).status).toBe(401); }
    finally { now.mockRestore(); }
    const fresh = await (await call("/session-access", instanceToken, { ...grantInput,
      body: JSON.stringify({ projectIds: [a.id] }) })).json() as typeof grant;
    expect((await call(`/session-access/${fresh.id}`, instanceToken, { method: "DELETE" })).status).toBe(204);
    expect((await call("/sessions", fresh.token)).status).toBe(401);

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
