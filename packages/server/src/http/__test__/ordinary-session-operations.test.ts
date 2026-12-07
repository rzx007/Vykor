import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CURRENT_PROTOCOL_VERSION, DESKTOP_SESSION_ORIGIN, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { readSessionRuntimeConfig } from "../../application/session/configuration/runtime-configuration.js";
import { VykorHttpServer } from "../server.js";
import { openDesktopDocument } from "./desktop-document-fixture.js";

it("updates only explicit fields on an authorized ordinary session and verifies the original library", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-ordinary-operations-"));
  const options = { storePath: join(root, "sessions.db"), token: "instance", logger: () => {} };
  let server = new VykorHttpServer(options);
  await server.listen();
  const request = (path: string, token: string, body?: object, method = body ? "POST" : "GET") =>
    server.app.request(path, { method, body: body && JSON.stringify(body), headers: {
      [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: `Bearer ${token}`,
    } });
  try {
    const a = join(root, "a"), b = join(root, "b");
    mkdirSync(a); mkdirSync(b);
    const own = await server.application.projects.inspect(a);
    const foreign = await server.application.projects.inspect(b);
    server.store.sessions.create({ id: "own", cwd: a, projectId: own.id, model: "test" });
    server.store.sessions.create({ id: "foreign", cwd: b, projectId: foreign.id, model: "test" });
    const granted = await request("/session-access", "instance", {
      projectIds: [own.id],
      operations: ["session.rename", "session.pin", "session.configure", "session.fork", "session.archive", "session.delete", "workflow.cancel"],
    });
    expect(granted.status).toBe(201);
    const { token } = await granted.json();
    const libraryID = server.store.libraryId;
    expect((await request("/sessions/foreign/rename", token, { libraryID, title: "leak" })).status).toBe(403);
    expect((await request("/sessions/own/rename", token, { libraryID: "another-library", title: "wrong" })).status).toBe(409);
    expect((await request("/sessions/own/rename", token, { libraryID, title: "wrong", metadata: {} })).status).toBe(400);
    expect((await request("/sessions/own", token, { metadata: {} }, "PATCH")).status).toBe(403);
    expect((await request("/sessions/own/hard", token, undefined, "DELETE")).status).toBe(403);
    const rename = await request("/sessions/own/rename", token, { libraryID, title: "renamed" });
    expect(rename.status).toBe(200);
    expect((await rename.json()).session.title).toBe("renamed");
    const pin = await request("/sessions/own/pin", token, { libraryID, pinned: true });
    const pinned = await pin.json();
    expect(pin.status, JSON.stringify(pinned)).toBe(200);
    expect(pinned.session.metadata.desktop.pinnedAt).toBeGreaterThan(0);
    expect((await request("/sessions/own/configuration", token, { libraryID, permissionMode: "full_access" })).status).toBe(403);
    expect((await request("/session-sidebar/composer-catalog?cwd=" + encodeURIComponent(b), token)).status).toBe(400);
    expect((await request("/session-sidebar/context-usage?projectId=" + foreign.id, token)).status).toBe(403);
    expect((await request("/sessions/foreign/goal", token)).status).toBe(403);
    expect((await request("/sessions/foreign/workflows", token)).status).toBe(403);
    expect((await request("/jobs?sessionId=own", token)).status).toBe(403);
    expect((await request("/sessions/own/workflows/foreign-job/cancel", token, { libraryID })).status).toBe(404);

    const forkID = "fork-" + randomUUID();
    const forkInput = { libraryID, forkID, copyHistory: false };
    const fork = await request("/sessions/own/fork-persistent", token, forkInput);
    const payload = await fork.json();
    expect(fork.status, JSON.stringify(payload)).toBe(201);
    const { session: branch } = payload;
    expect(branch).toMatchObject({ id: forkID, parentId: "own", projectId: own.id });
    expect(branch.storage).not.toBe("memory");
    expect(await (await request("/sessions/own/fork-persistent", token, forkInput)).json())
      .toMatchObject({ session: { id: forkID } });
    expect((await request("/sessions/own/fork-persistent", token, { ...forkInput, copyHistory: true })).status).toBe(409);
    expect(server.store.sessions.listChildren("own")).toHaveLength(1);
    server.store.sessions.create({
      id: "agent-child", parentId: branch.id, cwd: a, model: "test", metadata: { childId: "agent-task" },
    });
    server.store.runs.createSessionTask({ id: "agent-task", sessionId: branch.id, childSessionId: "agent-child",
      type: "agent", description: "Related agent", cwd: a });
    expect((await request(`/sessions/${branch.id}/archive`, token, { libraryID })).status).toBe(200);
    expect(await (await request(`/sessions/${branch.id}/remove`, token, { libraryID })).json())
      .toEqual({ deletedSessionIds: [branch.id] });
    expect(server.store.sessions.get("agent-child")).toBeUndefined();
    const deleted = await request("/sessions/own/fork-persistent", token, forkInput);
    expect(deleted.status).toBe(410);
    expect(await deleted.json()).toMatchObject({ code: "ordinary_fork_deleted" });
    expect(server.store.sessions.get(forkID)).toBeUndefined();
    server.store.sessions.create({ id: "foreign-descendant", parentId: "own", cwd: b, projectId: foreign.id, model: "test" });
    expect((await request("/sessions/own/remove", token, { libraryID })).status).toBe(403);
    expect(server.store.sessions.get("foreign-descendant")).toBeDefined();
    await server.close();
    server = new VykorHttpServer(options);
    await server.listen();
    expect(server.store.libraryId).toBe(libraryID);
    const renewed = await request("/session-access", "instance", {
      projectIds: [own.id], operations: ["session.fork"],
    });
    const grant = await renewed.json();
    expect((await request("/sessions/own/fork-persistent", grant.token, forkInput)).status).toBe(410);
    expect(server.store.sessions.get(forkID)).toBeUndefined();
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("allows the trusted Desktop to change a session's approval mode independently of the workspace default", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-desktop-session-approval-"));
  let workspaceMode: "ask" | "plan" = "ask";
  let settingsUnavailable = false;
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token: "instance", logger: () => {},
    getSettingsForCwd: async () => {
      if (settingsUnavailable) throw new Error("Fixture workspace settings could not be read");
      return { model: "test", permission: { mode: workspaceMode } } as never;
    },
  });
  try {
    const { url } = await server.listen();
    const project = await server.application.projects.inspect(root);
    server.store.sessions.create({ id: "chat", cwd: root, projectId: project.id, model: "test",
      metadata: { runtime: { model: "test", permissionMode: "plan" } },
    });
    server.store.sessions.create({ id: "scheduled", cwd: root, projectId: project.id, model: "test",
      metadata: { scheduledTask: { taskId: "task" }, runtime: { model: "test", workMode: "plan", approvalMode: "ask" } },
    });
    server.store.sessions.create({ id: "delegated", cwd: root, projectId: project.id, model: "test", parentId: "scheduled",
      metadata: { childId: "job", origin: "child_session", runtime: { model: "test", workMode: "plan", approvalMode: "ask" } },
    });
    const desktop = await openDesktopDocument(url, "instance", DESKTOP_SESSION_ORIGIN);
    const restricted = await openDesktopDocument(url, "instance", DESKTOP_SESSION_ORIGIN, [project.id]);
    const headers = { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: "Bearer instance" };
    const configure = async (document: typeof desktop, patch: object) => {
      const response = await fetch(url + "/sessions/chat/configuration", {
        method: "POST",
        headers: { ...headers, ...document.headers, "content-type": "application/json" },
        body: JSON.stringify({ libraryID: server.store.libraryId, ...patch }),
      });
      return { status: response.status, body: await response.json() };
    };

    for (const approvalMode of ["auto_review", "full_access", "ask"]) {
      settingsUnavailable = approvalMode === "ask";
      const result = await configure(desktop, { permissionMode: approvalMode });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(readSessionRuntimeConfig(result.body.session)).toMatchObject({ approvalMode, workMode: "plan" });
    }
    settingsUnavailable = false;
    expect(await configure(restricted, { permissionMode: "full_access" })).toMatchObject({ status: 403 });

    const patchRuntime = (id: string, runtime: object, metadata: object = {}) => server.app.request(`/sessions/${id}`, {
      method: "PATCH", headers, body: JSON.stringify({ metadata: { ...metadata, runtime } }),
    });
    expect((await patchRuntime("chat", { permissionMode: "default" })).status).toBe(400);
    expect((await patchRuntime("scheduled", {}, { scheduledTask: null })).status).toBe(200);
    expect(server.store.sessions.get("scheduled")?.metadata.scheduledTask).toEqual({ taskId: "task" });
    expect((await patchRuntime("scheduled", { workMode: "execute" })).status).toBe(409);
    expect(readSessionRuntimeConfig(server.store.sessions.get("scheduled")!).workMode).toBe("plan");
    expect((await patchRuntime("delegated", {}, { childId: null, origin: null })).status).toBe(200);
    expect(server.store.sessions.get("delegated")?.metadata).toMatchObject({ childId: "job", origin: "child_session" });
    expect((await patchRuntime("delegated", { workMode: "execute" })).status).toBe(409);

    expect(await configure(desktop, { permissionMode: "auto_review" })).toMatchObject({ status: 200 });
    workspaceMode = "plan";
    expect(await configure(desktop, { workMode: "execute" })).toMatchObject({
      status: 200, body: { session: { metadata: { runtime: { workMode: "execute", approvalMode: "auto_review" } } } },
    });
    expect(server.store.sessions.get("chat")?.metadata.runtime).not.toHaveProperty("permissionMode");
    expect(await configure(desktop, { workMode: "plan" })).toMatchObject({
      status: 400, body: { error: "Plan mode has been retired" },
    });
    expect((await patchRuntime("chat", { permissionMode: "plan" })).status).toBe(400);
    expect(await configure(restricted, { permissionMode: "full_access" })).toMatchObject({ status: 403 });
    workspaceMode = "ask";

    await desktop.close();
    await expect.poll(async () => {
      const response = await fetch(url + "/session-sidebar/write-access", { headers: { ...headers, ...desktop.headers } });
      await response.arrayBuffer();
      return response.status;
    }).toBe(401);
    expect(await configure(desktop, { permissionMode: "full_access" })).toMatchObject({ status: 401 });
    expect(server.store.sessions.get("chat")?.metadata.runtime).toMatchObject({ approvalMode: "auto_review" });
    await restricted.close();
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
