import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CURRENT_PROTOCOL_VERSION, DESKTOP_DOCUMENT_HEADER, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { VykorHttpServer } from "../server.js";
import { MAX_JSON_BODY_BYTES } from "../support.js";
import { openDesktopDocument } from "./desktop-document-fixture.js";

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
    expect(preflight.headers.get("access-control-allow-headers")).not.toContain(DESKTOP_DOCUMENT_HEADER);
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
      .toMatchObject({ projects: expect.arrayContaining([expect.objectContaining({ id: newProject.id, path: newProject.path })]) });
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

it("authorizes only named platform operations for the trusted Desktop document", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-desktop-platform-"));
  const origin = "vykor-desktop://app";
  const instanceToken = "test-instance";
  const server = new VykorHttpServer({
    storePath: join(root, "sessions.db"), token: instanceToken, logger: () => {},
    settings: { model: "test", apiFormat: "openai", maxTurns: 5, permission: { mode: "default" },
      agentEnvironment: { kind: "native" }, sandbox: { enabled: false } },
  });
  try {
    const { url } = await server.listen();
    const firstPath = join(root, "first");
    const otherPath = join(root, "other");
    mkdirSync(firstPath); mkdirSync(otherPath);
    const first = await server.application.projects.inspect(firstPath);
    const other = await server.application.projects.inspect(otherPath);
    server.store.sessions.create({ id: "first-session", cwd: firstPath, projectId: first.id, model: "test" });
    server.store.sessions.create({ id: "other-session", cwd: otherPath, projectId: other.id, model: "test" });
    const approvals = server.application.permissions;
    const allowSession = async (sessionId: string) => {
      const pending = approvals.ask({ sessionId, toolName: "Write", input: { path: "fixture" } });
      const approval = approvals.listRequests({ sessionId, status: "pending" })[0]!;
      approvals.reply({ requestId: approval.id, status: "approved", decision: "session" });
      await pending;
      return approval.id;
    };
    const firstApproval = await allowSession("first-session");
    const otherApproval = await allowSession("other-session");
    const request = (path: string, method: string, token: string, requestOrigin?: string, input?: unknown, documentId?: string) =>
      fetch(url + path, {
        method, headers: {
          [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
          authorization: "Bearer " + token,
          ...(requestOrigin && { origin: requestOrigin }),
          ...(documentId && { [DESKTOP_DOCUMENT_HEADER]: documentId }),
          ...(input !== undefined && { "content-type": "application/json" }),
        },
        ...(input !== undefined && { body: JSON.stringify(input) }),
      });
    const documentId = "2a25920e-6cd3-42cc-b09d-e0089703d537";
    const register = (input: Record<string, unknown>) =>
      request("/session-access/desktop", "POST", instanceToken, undefined, input);

    expect((await register({ clientId: documentId, origin: "https://other.example" })).status).toBe(400);
    expect((await register({ origin })).status).toBe(400);
    const ordinary = await (await request("/session-access", "POST", instanceToken, undefined, { origin })).json() as { token: string };
    const grant = await openDesktopDocument(url, instanceToken, origin, [first.id], documentId);
    const desktop = (path: string, method: string, input?: unknown) =>
      request(path, method, instanceToken, origin, input, grant.id);
    const preflight = await fetch(url + "/schedules/status", { method: "OPTIONS", headers: {
      origin, "access-control-request-method": "GET",
      "access-control-request-headers": `${DESKTOP_DOCUMENT_HEADER},${PROTOCOL_VERSION_HEADER}`,
    } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
    expect(preflight.headers.get("access-control-allow-headers")).toContain(DESKTOP_DOCUMENT_HEADER);
    expect((await request("/schedules/status", "GET", ordinary.token, origin)).status).toBe(403);
    expect((await request("/schedules/status", "GET", instanceToken, "https://other.example", undefined, grant.id)).status).toBe(403);
    expect((await request("/schedules/status", "GET", instanceToken, undefined, undefined, grant.id)).status).toBe(403);
    expect((await request("/schedules/status", "GET", instanceToken, origin)).status).toBe(403);
    expect((await request("/schedules/status", "GET", ordinary.token, origin, undefined, grant.id)).status).toBe(401);
    expect((await desktop("/schedules/status", "GET")).status).toBe(200);
    expect((await desktop("/sessions", "GET")).status).toBe(200);

    const create = await desktop("/schedules/tasks", "POST", {
      name: "Reports", prompt: "Run an example", recurrence: "FREQ=DAILY",
      recurrenceFormat: "rrule", timezone: "UTC", status: "paused", destination: "standalone",
      projectPaths: [firstPath],
    });
    expect(create.status).toBe(201);
    expect((await desktop("/projects/inspect", "POST", { path: firstPath })).status).toBe(200);
    expect((await desktop("/projects/inspect", "POST", { path: firstPath, extra: "a".repeat(MAX_JSON_BODY_BYTES) })).status).toBe(400);
    expect((await desktop("/projects/inspect", "POST", { path: otherPath })).status).toBe(403);
    expect((await desktop("/projects/branches/create", "POST", { path: otherPath, branch: "new" })).status).toBe(403);
    expect((await desktop("/projects/git?path=" + encodeURIComponent(otherPath), "GET")).status).toBe(403);
    expect((await desktop("/projects/" + first.id + "/rebind", "POST", { path: root })).status).toBe(403);
    expect((await desktop("/settings/personalization?projectId=" + other.id, "GET")).status).toBe(403);
    expect((await desktop("/sessions/other-session/plugin-apps/catalog", "GET")).status).toBe(403);
    expect((await desktop("/git/changes?sessionId=other-session", "GET")).status).toBe(403);
    const terminal = { scope: { kind: "project", projectId: other.id }, runtime: "local" };
    expect((await desktop("/terminals", "POST", terminal)).status).toBe(403);
    expect((await request("/terminals", "POST", instanceToken, undefined, terminal, grant.id)).status).toBe(403);
    expect(await (await desktop("/permissions/approvals/summary", "GET")).json())
      .toEqual({ approvals: [{ id: firstApproval, sessionId: "first-session", toolName: "Write", updatedAt: expect.any(Number) }] });
    expect((await desktop("/permissions/approvals/" + otherApproval + "/revoke", "POST")).status).toBe(404);
    expect((await desktop("/permissions/approvals/" + firstApproval + "/revoke", "POST")).status).toBe(200);
    expect(approvals.listApprovals().map(approval => approval.id)).toEqual([otherApproval]);
    expect((await desktop("/attachments/storage", "GET")).status).toBe(403);
    expect((await desktop("/maintenance/cleanup/execute", "POST", {})).status).toBe(403);
    expect((await desktop("/mcp/configuration", "GET")).status).toBe(200);
    expect((await request("/mcp/configuration", "GET", instanceToken, origin)).status).toBe(403);
    expect((await desktop("/session-access", "POST", { origin })).status).toBe(403);
    expect((await desktop("/maintenance/prepare-restart", "POST")).status).toBe(403);

    const budgetPath = "/maintenance/usage/budget";
    const initialBudget = { enabled: false, tokens: null, amount: null, currency: "USD" };
    const nextBudget = { ...initialBudget, enabled: true, tokens: 2500 };
    const changeBudget = { ...nextBudget, expected: initialBudget };
    expect((await desktop(budgetPath, "POST", changeBudget)).status).toBe(403);
    expect((await request(budgetPath, "POST", ordinary.token, origin, changeBudget)).status).toBe(403);
    const wholeLibrary = await openDesktopDocument(url, instanceToken, origin);
    const wholeDesktop = (path: string, method: string, input?: unknown) =>
      request(path, method, instanceToken, origin, input, wholeLibrary.id);
    const changed = await wholeDesktop(budgetPath, "POST", changeBudget);
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({ budget: nextBudget });
    expect((await wholeDesktop(budgetPath, "POST", changeBudget)).status).toBe(409);
    expect((await request("/session-access/" + wholeLibrary.id, "DELETE", instanceToken)).status).toBe(204);
    expect((await wholeDesktop(budgetPath, "POST", changeBudget)).status).toBe(401);

    await grant.close();
    await vi.waitFor(async () => {
      expect((await desktop("/sessions", "GET")).status).toBe(401);
    });
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(["archive", "git"] as const)("scopes the Desktop plugin %s source and rejects a closed document before publication", async source => {
  const root = mkdtempSync(join(tmpdir(), "vykor-desktop-archive-"));
  const origin = "vykor-desktop://app";
  const instanceToken = "test-instance";
  const archiveDigest = "a".repeat(64);
  const mayCommit = Promise.withResolvers<void>();
  const admitted = Promise.withResolvers<void>();
  const publish = vi.fn();
  const previewArchive = vi.fn(async () => ({
    archiveDigest, identity: { id: "dev.example.archive", name: "Archive", version: "1.0.0" },
    requestedPermissions: [], approvalRequired: false, inventory: {},
    diagnostics: [{ severity: "warning" as const, phase: "load" as const, code: "fixture_preview", message: root, path: root }],
  }));
  const installArchive = vi.fn(async ({ validateBeforeCommit }: { validateBeforeCommit?: () => Promise<void> }) => {
    admitted.resolve();
    await mayCommit.promise;
    await validateBeforeCommit?.();
    publish();
    return { message: "installed" };
  });
  const previewGit = vi.fn(async () => ({ ...await previewArchive(), sourceDigest: archiveDigest,
    url: "https://example.invalid/plugin.git", commit: "f".repeat(40) }));
  const server = new VykorHttpServer({
    storePath: join(root, "sessions.db"), token: instanceToken, logger: () => {},
    settings: { model: "test", apiFormat: "openai", maxTurns: 5, permission: { mode: "default" },
      agentEnvironment: { kind: "native" }, sandbox: { enabled: false } },
    services: { plugin: { list: async () => ({ plugins: [], warnings: [] }), setEnabled: vi.fn(),
      previewArchive, installArchive, previewGit, installGit: installArchive } },
  });
  let installing: Promise<Response> | undefined;
  try {
    const { url } = await server.listen();
    const cwd = join(root, "first"), other = join(root, "other");
    mkdirSync(cwd); mkdirSync(other);
    const project = await server.application.projects.inspect(cwd);
    await server.application.projects.inspect(other);
    const request = (path: string, token: string, method: string, headers: Record<string, string> = {}, body?: RequestInit["body"]) =>
      fetch(url + path, { method, body, headers: { ...headers, authorization: "Bearer " + token,
        [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION) } });
    const payload = (dir: string) => {
      if (source === "git") return JSON.stringify({ cwd: dir, url: "https://example.invalid/plugin.git",
        expectedSourceDigest: archiveDigest, approvedPermissions: [] });
      const body = new FormData();
      body.set("metadata", JSON.stringify({ cwd: dir, expectedArchiveDigest: archiveDigest, approvedPermissions: [] }));
      body.set("archive", new File(["archive"], "plugin.zip"));
      return body;
    };
    const sourceHeaders = source === "git" ? { "content-type": "application/json" } : {};
    const desktop = await openDesktopDocument(url, instanceToken, origin, [project.id]);
    const ordinaryGrant = await (await request("/session-access", instanceToken, "POST", { "content-type": "application/json" },
      JSON.stringify({ origin }))).json() as { token: string };
    const preview = `/plugins/${source}/preview`;
    const headers = { ...desktop.headers, ...sourceHeaders } as Record<string, string>;
    expect((await request(preview, ordinaryGrant.token, "POST", { origin, ...sourceHeaders } as Record<string, string>, payload(cwd))).status).toBe(403);
    expect((await request(preview, instanceToken, "POST", headers, payload(other))).status).toBe(403);
    const result = await request(preview, instanceToken, "POST", headers, payload(cwd));
    expect(result.status).toBe(200);
    const previewText = await result.text();
    expect(previewText).toContain("fixture_preview");
    expect(previewText).not.toContain(root);
    previewArchive.mockRejectedValueOnce({ body: { code: "plugin_archive_invalid", message: root,
      diagnostics: [{ code: "fixture_broken_archive", message: root, path: root }] } });
    const invalid = await request(preview, instanceToken, "POST", headers, payload(cwd));
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ code: "plugin_archive_invalid", message: source === "archive"
      ? "The plugin archive could not be processed." : "The plugin Git source could not be processed.",
      diagnostics: [{ code: "fixture_broken_archive" }] });
    expect(previewArchive).toHaveBeenCalledTimes(2);

    installing = request(`/plugins/${source}/install`, instanceToken, "POST", headers, payload(cwd));
    await Promise.race([admitted.promise, installing.then(response => { throw new Error("Install was not admitted: " + response.status); })]);
    expect((await request("/session-access/" + desktop.id, instanceToken, "DELETE")).status).toBe(204);
    mayCommit.resolve();
    expect((await installing).status).toBe(401);
    expect(publish).not.toHaveBeenCalled();
  } finally {
    mayCommit.resolve();
    await installing?.catch(() => undefined);
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
