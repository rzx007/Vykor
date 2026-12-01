import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { VykorHttpServer } from "../../../packages/server/src/http/server.js";
import { VykorClient } from "@rzx/client";

async function temporaryFixture(getSettingsForCwd = async () => ({ model: "test" })) {
  const root = mkdtempSync(join(tmpdir(), "vykor-document-temporary-"));
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token: "instance", logger: () => {},
    getSettingsForCwd: getSettingsForCwd as never });
  const { url } = await server.listen();
  const project = await server.application.projects.inspect(root);
  const parent = server.store.sessions.create({ id: "parent", cwd: root, projectId: project.id, model: "test" });
  const request = (path: string, token: string, body?: object, signal?: AbortSignal) => server.app.request(path, {
    method: body ? "POST" : "DELETE", body: body && JSON.stringify(body), signal,
    headers: { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: "Bearer " + token },
  });
  const issue = async (id: string) => {
    const response = await request("/session-access", "instance", {
      desktopDocumentId: id, projectIds: [project.id], operations: ["create", "auxiliary.destroy", "session.archive", "session.delete"],
    });
    const { token } = await response.json();
    return { token, client: new VykorClient({ baseUrl: url, token }).session };
  };
  const close = async () => { await server.close(); rmSync(root, { recursive: true, force: true }); };
  return { server, parent, request, issue, close, libraryID: server.store.libraryId, projectId: project.id };
}

it("releases only the closing document's temporary sessions and leaves its durable parent usable", async () => {
  const f = await temporaryFixture();
  try {
    const documentId = randomUUID();
    const owner = await f.issue(documentId);
    const next = await f.issue(randomUUID());
    const libraryID = f.libraryID;
    const side = await owner.client.forkSideChat({ sessionID: "temporary-" + randomUUID(), parentSessionID: f.parent.id, libraryID });
    const top = await owner.client.createTemporary({ sessionID: "temporary-" + randomUUID(), projectId: f.projectId, libraryID });
    const foreign = await next.client.createTemporary({ sessionID: "temporary-" + randomUUID(), projectId: f.projectId, libraryID });
    const read = f.server.application.control.acquireComposerCatalogUsage(side.session.id, side.session.cwd)!;
    const closing = f.request("/session-access/documents/" + documentId, "instance");
    try {
      await expect(owner.client.temporaryStatus({ sessionID: top.session.id, libraryID })).rejects.toMatchObject({ status: 401 });
      expect(f.server.store.sessions.get(side.session.id)).toBeDefined();
    } finally { read.release(); }
    const closed = await closing;
    expect(closed.status, await closed.text()).toBe(204);
    expect(f.server.store.sessions.get(side.session.id)).toBeUndefined();
    expect(f.server.store.sessions.get(top.session.id)).toBeUndefined();
    expect(await next.client.temporaryStatus({ sessionID: foreign.session.id, libraryID })).toMatchObject({ status: "created" });
    expect((await next.client.archive({ sessionID: f.parent.id, libraryID })).status).toBe("archived");
    expect(await next.client.delete({ sessionID: f.parent.id, libraryID })).toEqual([f.parent.id]);
  } finally { await f.close(); }
});

it("cancels auxiliary mutations before dispatch, including while a temporary workspace is resolving", async () => {
  const controller = new AbortController();
  const f = await temporaryFixture(async () => { controller.abort(); return { model: "test" }; });
  try {
    const owner = await f.issue(randomUUID());
    const id = "temporary-" + randomUUID();
    const { libraryID, projectId } = f;
    const top = await f.request("/sessions/temporary", owner.token, { id, projectId, libraryID }, controller.signal);
    expect.soft(top.status).toBe(499);
    expect.soft(f.server.store.sessions.get(id)).toBeUndefined();
    const sideId = "temporary-" + randomUUID();
    const side = await f.request("/sessions/parent/side-chat", owner.token, { id: sideId, libraryID }, AbortSignal.abort());
    expect.soft(side.status).toBe(499);
    expect.soft(f.server.store.sessions.get(sideId)).toBeUndefined();
    const original = await owner.client.forkSideChat({ parentSessionID: f.parent.id, sessionID: "temporary-" + randomUUID(), libraryID });
    const destroy = await f.request("/sessions/" + original.session.id + "/temporary/destroy", owner.token,
      { parentId: f.parent.id, libraryID }, AbortSignal.abort());
    expect.soft(destroy.status).toBe(499);
    expect(f.server.store.sessions.get(original.session.id)).toBeDefined();
  } finally { await f.close(); }
});

it("retains failed document cleanup for the original host without restoring document access", async () => {
  const f = await temporaryFixture();
  try {
    const documentId = randomUUID();
    const { client } = await f.issue(documentId);
    const sessionID = "temporary-" + randomUUID();
    const { libraryID, projectId } = f;
    const { session } = await client.createTemporary({ sessionID, projectId, libraryID });
    const foreign = f.server.store.sessions.create({ id: "foreign-child", parentId: sessionID, cwd: session.cwd, model: "test" });
    const closePath = "/session-access/documents/" + documentId;
    expect((await f.request(closePath, "instance")).status).toBe(409);
    expect(f.server.store.sessions.get(foreign.id)).toBeDefined();
    await expect(client.temporaryStatus({ sessionID, libraryID })).rejects.toMatchObject({ status: 401 });
    await expect((await f.issue(documentId)).client.temporaryStatus({ sessionID, libraryID })).rejects.toMatchObject({ status: 403 });
    await f.server.application.commands.deleteSessionTree(foreign.id);
    expect((await f.request(closePath, "instance")).status).toBe(204);
    expect(f.server.store.sessions.get(sessionID)).toBeUndefined();
    expect((await f.request(closePath, "instance")).status).toBe(204);
  } finally { await f.close(); }
});

it("keeps nested project-free forks readable and recoverable with the original scoped credential", async () => {
  const root = mkdtempSync(join(tmpdir(), "vykor-managed-forks-"));
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token: "instance", logger: () => {},
    outsideProjectWorkspaceRoot: join(root, "workspaces"), getSettingsForCwd: async () => ({ model: "test" }) as never });
  const { url } = await server.listen();
  try {
    const grant = await server.app.request("/session-access", { method: "POST", headers: {
      [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: "Bearer instance",
    }, body: JSON.stringify({ projectIds: [], allowManagedOutsideProject: true,
      operations: ["create", "session.fork", "session.archive"] }) });
    const client = new VykorClient({ baseUrl: url, token: (await grant.json()).token }).session;
    const libraryID = await client.library();
    const rootID = "ordinary-" + randomUUID();
    const { session: source } = await client.create({ sessionID: rootID, libraryID, location: "current" });
    let parent = source.id;
    const expected = [rootID];
    for (let depth = 0; depth < 2; depth++) {
      const forkID = "fork-" + randomUUID();
      const input = { sessionID: parent, libraryID, forkID, copyHistory: false };
      expect((await client.fork(input)).id).toBe(forkID);
      expect((await client.fork(input)).id).toBe(forkID);
      parent = forkID;
      expected.push(forkID);
    }
    // Sharing the physical working directory alone does not confer access.
    server.store.sessions.create({ id: "unrelated", cwd: source.cwd, model: "test" });
    expect((await client.list({ includeChildren: true })).map(session => session.id).sort()).toEqual(expected.sort());
    await expect.poll(async () => (await client.archive({ sessionID: rootID, libraryID })).status,
      { timeout: 5_000 }).toBe("archived");
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
