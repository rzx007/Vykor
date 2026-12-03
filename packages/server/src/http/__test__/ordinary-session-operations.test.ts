import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { VykorHttpServer } from "../server.js";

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
