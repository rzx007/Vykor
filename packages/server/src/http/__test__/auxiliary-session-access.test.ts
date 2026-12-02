import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { VykorHttpServer } from "../server.js";
import { pluginAppHarness } from "../../../test-helpers/plugin-app-harness.js";

it("interrupts an accepted temporary App action before waiting for its operation lease", async () => {
  const h = await pluginAppHarness("native-tools");
  const documentId = randomUUID();
  const sessionID = "temporary-" + randomUUID();
  try {
    const grant = await h.raw("/session-access", { clientId: documentId, projectIds: [h.session.projectId], operations: ["create"] });
    const { token } = await grant.json();
    const ordinaryAccess = await h.server().app.request('/session-sidebar/write-access', {
      headers: { authorization: 'Bearer ' + token, [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION) },
    });
    const { clientID } = await ordinaryAccess.json();
    const created = await h.server().app.request("/sessions/" + h.session.id + "/side-chat", {
      method: "POST", body: JSON.stringify({ id: sessionID, libraryID: h.store().libraryId, clientID }),
      headers: { authorization: "Bearer " + token, [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION) },
    });
    expect(created.status).toBe(201);
    const app = await h.pluginApps.open(sessionID, { pluginId: h.pluginId, surfaceId: "editor" });
    const request = { ...h.request, source: app.source, lease: app.lease!, expectedRevision: app.app.controlRevision,
      args: { value: "accepted", wait: true } };
    const { receipt } = await h.pluginApps.invoke(request);
    await expect.poll(h.effects, { timeout: 5_000 }).toBe(1);
    const closing = h.server().app.request("/session-access/clients/" + documentId, {
      method: "DELETE", headers: { authorization: "Bearer app-token", [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION) },
    });
    try {
      await expect.poll(() => h.store().sessions.get(sessionID), { timeout: 2_000 }).toBeUndefined();
      expect((await closing).status).toBe(204);
      expect(h.store().runs.getRun(receipt.runId)).toBeUndefined();
      expect(h.effects()).toBe(1);
    } finally {
      if (h.store().sessions.get(sessionID)) {
        await h.pluginApps.cancelAction(app.source, request.requestId);
        await closing;
      }
    }
  } finally {
    await h.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

it("authorizes an Agent view only through its real parent and task on state, events and parts", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-auxiliary-access-"));
  const server = new VykorHttpServer({
    storePath: join(root, "sessions.db"), token: "instance", logger: () => {},
    settings: { model: "test", apiFormat: "openai", maxTurns: 5, permission: { mode: "ask" },
      agentEnvironment: { kind: "native" }, sandbox: { enabled: false } },
  });
  const { url } = await server.listen();
  const call = (path: string, token = "instance", body?: unknown) => fetch(url + path, {
    headers: { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
      authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  });
  try {
    for (const id of ["parent", "outside"]) {
      const cwd = join(root, id);
      mkdirSync(cwd);
      const project = await server.application.projects.inspect(cwd);
      server.store.sessions.create({ id, cwd, projectId: project.id, model: "test" });
    }
    const cwd = join(root, "parent");
    for (const id of ["child", "fake-child"]) {
      server.store.sessions.create({ id, parentId: "parent", cwd, model: "test", metadata: { childId: "task" } });
    }
    server.store.runs.createSessionTask({ id: "task", sessionId: "parent", childSessionId: "child",
      type: "agent", description: "read report", cwd });
    const grant = await call("/session-access", "instance", {
      projectIds: [server.store.sessions.get("parent")!.projectId], operations: ["create", "session.archive", "session.rename"],
    });
    const { token } = await grant.json() as { token: string };
    const related = "&agentParentId=parent&agentTaskId=task";
    expect((await call("/sessions/child/state", token)).status).toBe(403);
    expect((await call("/sessions/child/state?" + related, token)).status).toBe(200);
    expect((await call("/events?sessionId=child" + related, token)).status).toBe(200);
    const live = await call("/events/stream?sessionId=child" + related, token);
    expect(live.status).toBe(200);
    await live.body!.cancel();
    expect((await call("/sessions/child/messages/unknown/parts/unknown?" + related, token)).status).toBe(404);
    expect((await call("/sessions/fake-child/state?" + related, token)).status).toBe(403);
    expect((await call("/sessions/child/state?agentParentId=outside&agentTaskId=task", token)).status).toBe(403);
    expect((await call("/sessions/child/files?" + related, token)).status).toBe(403);
    expect((await call("/sessions/parent/state?" + related, token)).status).toBe(403);
    expect(await (await call("/sessions/child/agent-status?" + related, token)).json())
      .toEqual({ sessionID: "child", status: "idle", needsInput: false });
    expect((await call("/sessions/child/agent-status", token)).status).toBe(403);
    const statusStream = await call("/sessions/child/agent-status/stream?" + related, token);
    expect(statusStream.status).toBe(200);
    const statusReader = statusStream.body!.getReader();
    expect(new TextDecoder().decode((await statusReader.read()).value))
      .toBe('data: {"sessionID":"child","status":"idle","needsInput":false}\n\n');
    await statusReader.cancel();

    const documentId = randomUUID();
    const documentGrant = async (clientId: string) => {
      const response = await call("/session-access", "instance", {
        projectIds: [server.store.sessions.get("parent")!.projectId], clientId,
        operations: ["create", "auxiliary.destroy"],
      });
      expect(response.status).toBe(201);
      return (await response.json() as { token: string }).token;
    };
    const owner = await documentGrant(documentId);
    const otherDocument = await documentGrant(randomUUID());
    const { libraryID, clientID } = await (await call("/session-sidebar/write-access", owner)).json() as { libraryID: string; clientID: string };
    const { clientID: otherClientID } = await (await call("/session-sidebar/write-access", otherDocument)).json() as { clientID: string };
    const rename = await server.app.request("/sessions/parent/rename", {
      method: "POST", signal: AbortSignal.abort(),
      headers: { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
        authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ libraryID, title: "Cancelled before admission" }),
    });
    expect(rename.status).toBe(499);
    expect(server.store.sessions.get("parent")?.title).not.toBe("Cancelled before admission");
    expect((await call("/sessions/parent/side-chat", token, { id: "temporary-" + randomUUID(), libraryID })).status).toBe(409);
    const projectId = server.store.sessions.get("parent")!.projectId;
    server.store.sessions.create({ id: "workflow-parent", cwd, projectId, model: "test" });
    server.store.sessions.create({ id: "workflow-child", parentId: "workflow-parent", cwd, projectId, model: "test",
      metadata: { childId: "workflow-task" } });
    server.store.runs.createSessionTask({ id: "workflow-task", sessionId: "workflow-parent", type: "workflow",
      childSessionId: "workflow-child", description: "not an Agent", cwd });
    expect((await call("/sessions/workflow-parent/archive", token, { libraryID })).status).toBe(403);
    expect(server.store.sessions.get("workflow-child")?.status).toBe("idle");
    const id = "temporary-" + randomUUID();
    const fork = await call("/sessions/parent/side-chat", owner, { id, libraryID, clientID });
    expect(fork.status, await fork.clone().text()).toBe(201);
    expect(await fork.json()).toMatchObject({ session: { id, parentId: "parent", storage: "memory" } });
    expect((await call("/sessions/parent/side-chat", owner, { id, libraryID, clientID })).status).toBe(201);
    const renewed = await documentGrant(documentId);
    expect((await call(`/sessions/${id}/state`, renewed)).status).toBe(200);
    expect((await call(`/events?sessionId=${id}`, renewed)).status).toBe(200);
    expect((await call(`/sessions/${id}/state`, otherDocument)).status).toBe(403);
    expect((await call(`/sessions/${id}/temporary/destroy`, otherDocument, { libraryID, clientID: otherClientID, parentId: "parent" })).status).toBe(403);
    expect((await call(`/sessions/${id}/temporary/destroy`, renewed, { libraryID, clientID, parentId: "parent" })).status).toBe(200);
    expect(await (await call(`/sessions/${id}/temporary/status?parentId=parent&libraryID=${libraryID}&clientID=${clientID}`, renewed)).json())
      .toEqual({ status: "destroyed" });
    expect((await call(`/sessions/${id}/state`, renewed)).status).toBe(403);
    expect((await call("/sessions/parent/side-chat", owner, { id, libraryID, clientID })).status).toBe(409);

    const topId = "temporary-" + randomUUID();
    const top = await call("/sessions/temporary", renewed, { id: topId, libraryID, clientID, projectId });
    expect(top.status, await top.clone().text()).toBe(201);
    expect(await top.json()).toMatchObject({ session: { id: topId, storage: "memory", projectId } });
    expect((await call(`/sessions/${topId}/state`, owner)).status).toBe(200);
    expect((await call(`/sessions/${topId}/state`, otherDocument)).status).toBe(403);
    const closed = await fetch(`${url}/session-access/clients/${documentId}`, {
      method: "DELETE",
      headers: { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: "Bearer instance" },
    });
    expect(closed.status).toBe(204);
    expect((await call(`/sessions/${topId}/state`, owner)).status).toBe(401);
    expect((await call(`/sessions/${topId}/state`, await documentGrant(documentId))).status).toBe(403);
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
