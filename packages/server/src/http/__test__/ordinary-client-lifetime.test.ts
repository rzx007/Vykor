import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CURRENT_PROTOCOL_VERSION, DESKTOP_DOCUMENT_HEADER, DESKTOP_SESSION_ORIGIN, PROTOCOL_VERSION_HEADER, type SessionRecord } from "@vykor/protocol";
import { VykorHttpServer } from "../server.js";
import { DaemonAgentEventProjector } from "../../application/agent/daemon-agent-event-projector.js";
import type { AgentEvent } from "@vykor/agent-contracts";
import { openDesktopDocument } from "./desktop-document-fixture.js";

async function fixture(settings = async () => ({ model: "test" })) {
  const directory = mkdtempSync(join(tmpdir(), "vykor-ordinary-client-"));
  const options = { storePath: join(directory, "sessions.db"), token: "instance", logger: () => {},
    getSettingsForCwd: settings as never };
  let server = new VykorHttpServer(options);
  await server.application.ready();
  const project = await server.application.projects.inspect(directory);
  const request = (path: string, token: string, body?: object, method = body ? "POST" : "GET", signal?: AbortSignal) =>
    server.app.request(path, { method, body: body && JSON.stringify(body), signal, headers: {
      [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: `Bearer ${token}`,
    } });
  const issue = async (clientId?: string, ttlSeconds = 900) => {
    const response = await request("/session-access", "instance", { ...(clientId ? { clientId } : {}), ttlSeconds,
      projectIds: [project.id], operations: ["create", "auxiliary.destroy", "session.configure"] });
    expect(response.status, await response.clone().text()).toBe(201);
    const grant = await response.json() as { id: string; token: string; expiresAt: number };
    const access = await (await request("/session-sidebar/write-access", grant.token)).json() as { libraryID: string; clientID: string };
    expect(access.clientID).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
    return { ...grant, ...access };
  };
  const create = async (grant: Awaited<ReturnType<typeof issue>>, id = "temporary-" + randomUUID()) => {
    const input = { id, libraryID: grant.libraryID, clientID: grant.clientID, projectId: project.id };
    const response = await request("/sessions/temporary", grant.token, input);
    expect(response.status, await response.clone().text()).toBe(201);
    return { input, session: (await response.json()).session as SessionRecord };
  };
  const status = (grant: Awaited<ReturnType<typeof issue>>, id: string) => request(
    `/sessions/${id}/temporary/status?libraryID=${grant.libraryID}&clientID=${grant.clientID}`, grant.token);
  return { get server() { return server; }, directory, project, request, issue, create, status,
    restart: async () => { await server.close(); server = new VykorHttpServer(options); await server.application.ready(); },
    close: async () => { await server.close(); rmSync(directory, { recursive: true, force: true }); } };
}

it("creates ordinary temporary sessions without Desktop and rejects a forged client identity", async () => {
  const f = await fixture();
  try {
    const owner = await f.issue();
    const other = await f.issue();
    expect(other.clientID).not.toBe(owner.clientID);
    const { input, session } = await f.create(owner);
    expect((await f.status(owner, session.id)).status).toBe(200);
    const stream = await f.request(`/events/stream?sessionId=${session.id}`, owner.token);
    expect(stream.status).toBe(200);
    await stream.body!.cancel();
    expect((await f.status(owner, session.id)).status).toBe(200);
    expect((await f.request(`/sessions/${session.id}/state`, other.token)).status).toBe(403);
    expect((await f.request(`/sessions/${session.id}/temporary/destroy`, other.token,
      { libraryID: input.libraryID, clientID: input.clientID })).status).toBe(409);
    expect((await f.request("/sessions/temporary", other.token, { ...input, id: "temporary-" + randomUUID() })).status).toBe(409);
    expect((await f.request("/sessions/temporary", owner.token, { ...input, clientID: undefined })).status).toBe(409);
    expect(f.server.store.sessions.get(session.id)).toBeDefined();
  } finally { await f.close(); }
});

it("releases only the Desktop window whose host connection closed", async () => {
  const f = await fixture();
  const remove = vi.spyOn(f.server.application.commands, "deleteReleasedTemporaryTree")
    .mockRejectedValueOnce(new Error("Temporary cleanup was interrupted"));
  try {
    const { url } = await f.server.listen();
    const nativeHeaders = { authorization: "Bearer instance", [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION) };
    const openWindow = async () => {
      const id = randomUUID();
      const connection = await fetch(url + "/session-access/desktop", {
        method: "POST", headers: nativeHeaders, body: JSON.stringify({ clientId: id, origin: DESKTOP_SESSION_ORIGIN }),
      });
      expect(connection.status).toBe(200);
      const lease = connection.body!.getReader();
      expect(new TextDecoder().decode((await lease.read()).value)).toBe("ready\n");
      const headers = { ...nativeHeaders, origin: DESKTOP_SESSION_ORIGIN, [DESKTOP_DOCUMENT_HEADER]: id };
      const access = await (await fetch(url + "/session-sidebar/write-access", { headers })).json();
      const sessionId = "temporary-" + randomUUID();
      const created = await fetch(url + "/sessions/temporary", { method: "POST", headers, body: JSON.stringify({
        id: sessionId, projectId: f.project.id, libraryID: access.libraryID, clientID: access.clientID,
      }) });
      expect(created.status).toBe(201);
      return { headers, lease, sessionId };
    };
    const first = await openWindow();
    const second = await openWindow();
    const state = (target: string, headers: HeadersInit) => fetch(url + `/sessions/${target}/state`, { headers });
    expect((await state(first.sessionId, second.headers)).status).toBe(403);
    await first.lease.cancel();
    await expect.poll(() => f.server.store.sessions.get(first.sessionId)).toBeUndefined();
    expect(remove.mock.calls.map(([id]) => id)).toEqual([first.sessionId, first.sessionId]);
    expect((await state(second.sessionId, first.headers)).status).toBe(401);
    expect((await state(second.sessionId, second.headers)).status).toBe(200);
    await second.lease.cancel();
  } finally { remove.mockRestore(); await f.close(); }
});

it("keeps the Desktop registration stream alive without buffering unread heartbeats", async () => {
  const f = await fixture();
  const request = new AbortController();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const response = await f.request("/session-access/desktop", "instance", {
      clientId: randomUUID(), origin: DESKTOP_SESSION_ORIGIN,
    }, "POST", request.signal);
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    expect(decoder.decode((await reader.read()).value)).toBe("ready\n");

    await vi.advanceTimersByTimeAsync(45_000);
    expect(await Promise.race([reader.read(), Promise.resolve(null)])).toEqual({
      done: false, value: new TextEncoder().encode("\n"),
    });
    const next = reader.read();
    expect(await Promise.race([next, Promise.resolve("pending")])).toBe("pending");
    request.abort();
    await expect(next).resolves.toEqual({ done: true, value: undefined });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    request.abort();
    vi.useRealTimers();
    await f.close();
  }
});

it("retains a client through overlapping renewal and cleans it after its last grant is revoked", async () => {
  const f = await fixture();
  try {
    const clientId = randomUUID();
    const first = await f.issue(clientId);
    const { session } = await f.create(first);
    const renewed = await f.issue(clientId);
    expect(renewed.clientID).toBe(first.clientID);
    expect((await f.request(`/session-access/${first.id}`, "instance", undefined, "DELETE")).status).toBe(204);
    expect((await f.status(first, session.id)).status).toBe(401);
    expect((await f.status(renewed, session.id)).status).toBe(200);
    expect((await f.request(`/session-access/${renewed.id}`, "instance", undefined, "DELETE")).status).toBe(204);
    await expect.poll(() => f.server.store.sessions.get(session.id)).toBeUndefined();
    expect((await f.issue(clientId)).clientID).not.toBe(first.clientID);
  } finally { await f.close(); }
});

it("expires the last grant and preserves a different client's temporary session", async () => {
  const f = await fixture();
  try {
    const expiring = await f.issue(undefined, 1);
    const other = await f.issue();
    const expired = await f.create(expiring);
    const retained = await f.create(other);
    await expect.poll(() => f.server.store.sessions.get(expired.session.id), { timeout: 4_000 }).toBeUndefined();
    expect((await f.status(expiring, expired.session.id)).status).toBe(401);
    expect((await f.status(other, retained.session.id)).status).toBe(200);
  } finally { await f.close(); }
});

it("keeps a renewed client's temporary session when only the old grant expires", async () => {
  const f = await fixture();
  try {
    const clientId = randomUUID();
    const original = await f.issue(clientId, 1);
    const { session } = await f.create(original);
    const renewed = await f.issue(clientId);
    await expect.poll(async () => (await f.status(original, session.id)).status, { timeout: 4_000 }).toBe(401);
    expect((await f.status(renewed, session.id)).status).toBe(200);
  } finally { await f.close(); }
});

it("blocks alias reuse while its old owner waits for release, then creates a distinct incarnation", async () => {
  const f = await fixture();
  try {
    const clientId = randomUUID();
    const original = await f.issue(clientId);
    const { session } = await f.create(original);
    const read = f.server.application.control.acquireComposerCatalogUsage(session.id, session.cwd)!;
    const closing = f.request(`/session-access/clients/${clientId}`, "instance", undefined, "DELETE");
    try {
      await expect.poll(() => f.server.store.sessions.get(session.id)?.status).toBe("closing");
      expect((await f.request("/session-access", "instance", { clientId, projectIds: [f.project.id] })).status).toBe(409);
      expect((await f.status(original, session.id)).status).toBe(401);
    } finally { read.release(); }
    expect((await closing).status).toBe(204);
    const replacement = await f.issue(clientId);
    expect(replacement.clientID).not.toBe(original.clientID);
    const retained = await f.create(replacement);
    expect((await f.status(replacement, retained.session.id)).status).toBe(200);
  } finally { await f.close(); }
});

it("reuses the original creation after response loss and concurrent requests", async () => {
  const preparation = Promise.withResolvers<{ model: string }>();
  const f = await fixture(() => preparation.promise);
  try {
    const owner = await f.issue();
    const input = { id: "temporary-" + randomUUID(), libraryID: owner.libraryID, clientID: owner.clientID, projectId: f.project.id };
    const pending = [f.request("/sessions/temporary", owner.token, input), f.request("/sessions/temporary", owner.token, input)];
    preparation.resolve({ model: "test" });
    const results = await Promise.all(pending);
    expect(results.map(result => result.status)).toEqual([201, 201]);
    expect((await f.status(owner, input.id)).status).toBe(200);
    expect((await f.request("/sessions/temporary", owner.token, input)).status).toBe(201);
    expect(f.server.store.sessions.list({ includeArchived: true }).filter(session => session.id === input.id)).toHaveLength(1);
    expect((await f.request(`/sessions/${input.id}/temporary/destroy`, owner.token, input)).status).toBe(400);
    const target = { libraryID: owner.libraryID, clientID: owner.clientID };
    expect((await f.request(`/sessions/${input.id}/temporary/destroy`, owner.token, target)).status).toBe(200);
    expect((await f.request(`/sessions/${input.id}/temporary/destroy`, owner.token, target)).status).toBe(200);
    expect((await (await f.status(owner, input.id)).json()).status).toBe("destroyed");
    expect((await f.request("/sessions/temporary", owner.token, input)).status).toBe(409);
  } finally { preparation.resolve({ model: "test" }); await f.close(); }
});

it.each(["cancel", "revoke"] as const)("stops creation while settings resolve after %s", async action => {
  const preparation = Promise.withResolvers<{ model: string }>();
  const entered = Promise.withResolvers<void>();
  const f = await fixture(() => { entered.resolve(); return preparation.promise; });
  try {
    const owner = await f.issue();
    const input = { id: "temporary-" + randomUUID(), libraryID: owner.libraryID, clientID: owner.clientID, projectId: f.project.id };
    const cancellation = new AbortController();
    const pending = f.request("/sessions/temporary", owner.token, input, "POST", cancellation.signal);
    await entered.promise;
    if (action === "cancel") cancellation.abort();
    else expect((await f.request(`/session-access/${owner.id}`, "instance", undefined, "DELETE")).status).toBe(204);
    preparation.resolve({ model: "test" });
    expect((await pending).status).toBe(action === "cancel" ? 499 : 401);
    expect(f.server.store.sessions.get(input.id)).toBeUndefined();
    expect((await f.request(`/session-access/${owner.id}`, "instance", undefined, "DELETE")).status).toBe(204);
    expect((await f.request("/sessions/temporary", owner.token, input)).status).toBe(401);
  } finally { preparation.resolve({ model: "test" }); await f.close(); }
});

it.each(["memory", "sqlite"] as const)("does not recognize or delete a same-ID replacement (%s) made in the same millisecond", async storage => {
  const f = await fixture();
  try {
    const clientId = randomUUID();
    const owner = await f.issue(clientId);
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    // Keep the fixed clock inside the original grant lifetime.
    vi.mocked(Date.now).mockReturnValue(owner.expiresAt - 100);
    const { input, session } = await f.create(owner);
    await f.server.application.commands.deleteReleasedTemporaryTree(session.id, () => {});
    const replacement = f.server.store.sessions.create({ id: session.id, storage, cwd: f.directory, projectId: f.project.id, model: "test" });
    expect(replacement.createdAt).toBe(session.createdAt);
    expect((await f.status(owner, session.id)).status).toBe(409);
    expect((await f.request("/sessions/temporary", owner.token, input)).status).toBe(409);
    expect((await f.request(`/sessions/${session.id}/temporary/destroy`, owner.token,
      { libraryID: owner.libraryID, clientID: owner.clientID })).status).toBe(409);
    expect((await f.request(`/session-access/clients/${clientId}`, "instance", undefined, "DELETE")).status).toBe(409);
    expect(f.server.store.sessions.get(session.id)).toBeDefined();
    await f.server.application.commands.deleteReleasedTemporaryTree(session.id, () => {});
  } finally { vi.restoreAllMocks(); await f.close(); }
});

it.each(["memory", "sqlite"] as const)("rejects a foreign descendant (%s) before stopping or deleting its temporary tree", async storage => {
  const f = await fixture();
  try {
    const clientId = randomUUID();
    const owner = await f.issue(clientId);
    const { session } = await f.create(owner);
    // Prepare an impossible/malicious relationship through trusted test storage,
    // then exercise destruction through the production HTTP route.
    const child = f.server.store.sessions.create({ id: "foreign-child", parentId: session.id, cwd: f.directory, model: "test", storage: "memory" });
    if (storage === "sqlite") {
      const state = f.server.store as unknown as { state: { sessions: Record<string, SessionRecord> } };
      state.state.sessions[child.id]!.storage = "sqlite";
    }
    const target = { libraryID: owner.libraryID, clientID: owner.clientID };
    expect((await f.request(`/sessions/${session.id}/temporary/destroy`, owner.token, target)).status).toBe(409);
    expect(f.server.store.sessions.get(session.id)?.status).toBe("idle");
    expect((await f.request(`/session-access/clients/${clientId}`, "instance", undefined, "DELETE")).status).toBe(409);
    expect((await f.status(owner, session.id)).status).toBe(401);
    expect(f.server.store.sessions.get(session.id)?.status).toBe("idle");
    expect(f.server.store.sessions.get(child.id)).toBeDefined();
    await f.server.application.commands.deleteSessionTree(child.id);
    expect((await f.request(`/session-access/clients/${clientId}`, "instance", undefined, "DELETE")).status).toBe(204);
    expect(f.server.store.sessions.get(session.id)).toBeUndefined();
  } finally { await f.close(); }
});

it("changes the owner incarnation after daemon restart and refuses an old creation", async () => {
  const f = await fixture();
  try {
    const clientId = randomUUID();
    const original = await f.issue(clientId);
    const { input } = await f.create(original);
    await f.restart();
    const replacement = await f.issue(clientId);
    expect(replacement.libraryID).toBe(original.libraryID);
    expect(replacement.clientID).not.toBe(original.clientID);
    expect((await f.request("/sessions/temporary", replacement.token, input)).status).toBe(409);
    expect(f.server.store.sessions.get(input.id)).toBeUndefined();
  } finally { await f.close(); }
});

it("closes a temporary tree containing a real projected Agent child", async () => {
  const f = await fixture();
  try {
    const clientId = randomUUID();
    const owner = await f.issue(clientId);
    const { session } = await f.create(owner);
    const projector = new DaemonAgentEventProjector({
      projectorId: "temporary-child-fixture", rootSessionId: session.id, rootAgent: {} as never,
      store: f.server.store, transcriptProjection: {} as never,
      liveChildren: { register() {}, unregister() {} },
      events: { checkpoint: () => f.server.store.conversations.latestEventSeq(), publish() {}, publishSince() {} },
      log() {},
    });
    await projector.apply({ id: randomUUID(), type: "child.created", sequence: 1, occurredAt: new Date().toISOString(),
      context: { sessionId: session.id, agentId: "fixture-root", traceId: "fixture-trace" },
      data: { childId: "real-agent-task", sessionId: "real-agent-child", cwd: f.directory,
        spawn: { agent: "worker", prompt: "read", description: "read", cwd: f.directory } },
    } as AgentEvent);
    const child = f.server.store.sessions.get("real-agent-child")!;
    expect(child.storage).toBe("memory");
    expect(child.metadata.memorySessionNonce).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
    expect(child.metadata.memorySessionNonce).not.toBe(f.server.store.sessions.get(session.id)?.metadata.memorySessionNonce);
    expect((await f.request(`/session-access/clients/${clientId}`, "instance", undefined, "DELETE")).status).toBe(204);
    expect(f.server.store.sessions.get(session.id)).toBeUndefined();
    expect(f.server.store.sessions.get(child.id)).toBeUndefined();
  } finally { await f.close(); }
});

it("keeps the private creation nonce out of full state, history and sidebar responses", async () => {
  const f = await fixture();
  try {
    const owner = await f.issue();
    const { session } = await f.create(owner);
    const raw = f.server.store.sessions.get(session.id)!;
    const nonce = raw.metadata.memorySessionNonce;
    expect(nonce).toMatch(/^[0-9a-f-]{36}$/);
    for (const path of [`/sessions/${session.id}/state`, `/events?sessionId=${session.id}`]) {
      const response = await f.request(path, owner.token);
      expect(response.status).toBe(200);
      expect(await response.text()).not.toContain(String(nonce));
    }
    expect(session.metadata).not.toHaveProperty("memorySessionNonce");
    expect((await f.request(`/sessions/${session.id}/configuration`, owner.token,
      { libraryID: owner.libraryID, metadata: { memorySessionNonce: "forged" } })).status).toBe(400);
    expect((await f.request(`/sessions/${session.id}/configuration`, owner.token,
      { libraryID: owner.libraryID, pluginAutoSelectionEnabled: true })).status).toBe(200);
    expect(f.server.store.sessions.get(session.id)?.metadata.memorySessionNonce).toBe(nonce);
  } finally { await f.close(); }
});

it("closes only its own temporary clients before releasing a shared application and cancels expiry callbacks", async () => {
  const f = await fixture();
  const logs: { event: string }[] = [];
  const shared = new VykorHttpServer({ application: f.server.application, closeApplication: false, token: "shared-instance",
    logger: event => logs.push(event), getSettingsForCwd: async () => ({ model: "test" }) as never });
  const call = (path: string, token: string, body?: object) => shared.app.request(path, {
    method: body ? "POST" : "GET", body: body && JSON.stringify(body), headers: {
      [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: `Bearer ${token}`,
    } });
  try {
    const grant = await (await call("/session-access", "shared-instance", {
      ttlSeconds: 1, projectIds: [f.project.id], operations: ["create"],
    })).json();
    const access = await (await call("/session-sidebar/write-access", grant.token)).json();
    const id = "temporary-" + randomUUID();
    expect((await call("/sessions/temporary", grant.token, {
      libraryID: access.libraryID, clientID: access.clientID, id, projectId: f.project.id,
    })).status).toBe(201);
    const unrelated = f.server.application.commands.createSession({ cwd: f.directory, model: "test", storage: "memory" });
    await shared.close();
    expect(f.server.store.sessions.get(id)).toBeUndefined();
    expect(f.server.store.sessions.get(unrelated.id)).toBeDefined();
    await f.close();
    await new Promise(resolve => setTimeout(resolve, 1_100));
    expect(logs.filter(log => log.event === "session-client.cleanup.failed")).toEqual([]);
  } finally { await shared.close(); await f.close(); }
});

it("retries Desktop owner cleanup when a daemon stops with its window still registered", async () => {
  const f = await fixture();
  const shared = new VykorHttpServer({ application: f.server.application, closeApplication: false, token: "shared-instance",
    logger: () => {}, getSettingsForCwd: async () => ({ model: "test" }) as never });
  const remove = vi.spyOn(f.server.application.commands, "deleteReleasedTemporaryTree")
    .mockRejectedValueOnce(new Error("Temporary cleanup was interrupted"));
  try {
    const { url } = await shared.listen();
    const window = await openDesktopDocument(url, "shared-instance", DESKTOP_SESSION_ORIGIN, [f.project.id]);
    const headers = { ...window.headers, authorization: "Bearer shared-instance", [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION) };
    const { libraryID, clientID } = await (await fetch(url + "/session-sidebar/write-access", { headers })).json();
    const id = "temporary-" + randomUUID();
    expect((await fetch(url + "/sessions/temporary", { method: "POST", headers,
      body: JSON.stringify({ libraryID, clientID, id, projectId: f.project.id }),
    })).status).toBe(201);
    await shared.close();
    expect(remove.mock.calls.map(([sessionId]) => sessionId)).toEqual([id, id]);
    expect(f.server.store.sessions.get(id)).toBeUndefined();
  } finally { remove.mockRestore(); await shared.close().catch(() => undefined); await f.close(); }
});

it("reports unverified temporary cleanup after closing its listener and preserves a shared application", async () => {
  const f = await fixture();
  const shared = new VykorHttpServer({ application: f.server.application, closeApplication: false, token: "shared-instance",
    logger: () => {}, getSettingsForCwd: async () => ({ model: "test" }) as never });
  const { url } = await shared.listen();
  const call = (path: string, token: string, body?: object) => shared.app.request(path, {
    method: body ? "POST" : "GET", body: body && JSON.stringify(body), headers: {
      [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: `Bearer ${token}`,
    } });
  try {
    const { token } = await (await call("/session-access", "shared-instance", {
      projectIds: [f.project.id], operations: ["create"],
    })).json();
    const { libraryID, clientID } = await (await call("/session-sidebar/write-access", token)).json();
    const id = "temporary-" + randomUUID();
    expect((await call("/sessions/temporary", token, { libraryID, clientID, id, projectId: f.project.id })).status).toBe(201);
    f.server.store.sessions.create({ id: "foreign-shared-child", parentId: id, cwd: f.directory, model: "test" });
    await expect(shared.close()).rejects.toThrow(/cleanup/i);
    await expect(fetch(url + "/health")).rejects.toThrow();
    expect(f.server.store.sessions.get(id)).toBeDefined();
    expect(f.server.store.sessions.get("foreign-shared-child")).toBeDefined();
    const ordinary = f.server.application.commands.createSession({ cwd: f.directory, model: "test" });
    expect(f.server.application.queries.getSession(ordinary.id)).toBeDefined();
  } finally { await shared.close().catch(() => undefined); await f.close(); }
});
