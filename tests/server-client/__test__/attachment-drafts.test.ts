import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { VykorClient } from "@rzx/client";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { VykorHttpServer } from "../../../packages/server/src/http/server.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  cleanup.push(async () => release());
  return { promise, release };
}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "vykor-draft-reconcile-"));
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token: "admin", logger: () => {} });
  await server.listen();
  cleanup.push(async () => { await server.close(); rmSync(root, { recursive: true, force: true }); });
  const headers = (token: string) => ({ authorization: `Bearer ${token}`, [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION) });
  const grant = async () => {
    const response = await server.app.request("/session-access", { method: "POST", headers: headers("admin"),
      body: JSON.stringify({ projectIds: [], operations: ["prompt"] }) });
    expect(response.status).toBe(201);
    return await response.json() as { token: string; id: string; expiresAt: number };
  };
  const owner = await grant();
  const request = (path: string, init: RequestInit = {}, token = owner.token) =>
    server.app.request(path, { ...init, headers: { ...headers(token), ...init.headers } });
  const post = (draftID: string, body = "original", displayName = "original.txt", token = owner.token) =>
    request(`/attachments/drafts/${draftID}`, { method: "POST", headers: { "x-vykor-filename": displayName,
      "content-type": "text/plain" }, body }, token);
  const status = async (draftID: string, token = owner.token) =>
    await (await request(`/attachments/drafts/${draftID}`, {}, token)).json();
  return { server, owner, request, post, status, grant, headers };
}

it("recovers a lost SDK upload response and reuses the original ready asset on concurrent retries", async () => {
  const f = await fixture();
  let lose = true;
  const client = new VykorClient({ baseUrl: "http://localhost", token: f.owner.token,
    fetch: async (input, init) => {
      const response = await f.server.app.fetch(new Request(input, { ...init, duplex: "half" } as RequestInit));
      if (init?.method === "POST" && lose) { lose = false; throw new TypeError("fixture lost response"); }
      return response;
    } });
  const input = { draftID: "lost", displayName: "original.txt", mediaType: "text/plain", body: new TextEncoder().encode("original") };
  await expect(client.attachments.uploadDraft(input)).rejects.toThrow("lost response");
  const recovered = await client.attachments.draftStatus({ draftID: "lost" });
  expect(recovered.status).toBe("ready");
  if (recovered.status !== "ready") throw new Error("missing original asset");
  f.server.store.attachments.recordChatSource(recovered.asset.id, { id: "private-source", storage: "memory", metadata: {} });
  const retries = await Promise.all([client.attachments.uploadDraft(input), client.attachments.uploadDraft(input)]);
  expect(retries.map(asset => asset.id)).toEqual([recovered.asset.id, recovered.asset.id]);
  expect(retries[0]).not.toHaveProperty("chatSources");
  expect(f.server.store.attachments.listAttachments().filter(asset => asset.status === "ready")).toHaveLength(1);
  expect(await (await client.attachments.downloadScoped({ assetID: recovered.asset.id })).text()).toBe("original");
});

it("hides storage diagnostics when checking a ready draft", async () => {
  const f = await fixture();
  expect((await f.post("storage-failure")).status).toBe(201);
  vi.spyOn(f.server.application.attachments, "get").mockImplementation(() => {
    throw new Error("SQLITE_IOERR at C:/private/store.db session_input_attachment");
  });
  const response = await f.request("/attachments/drafts/storage-failure");
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: "Attachment request failed" });
});

it("reserves an uploading draft, rejects changed bytes or metadata, and hides it from another credential", async () => {
  const f = await fixture();
  const entered = gate(), released = gate();
  const actual = f.server.application.attachments.import.bind(f.server.application.attachments);
  vi.spyOn(f.server.application.attachments, "import").mockImplementationOnce(async input => {
    entered.release(); await released.promise; return actual(input);
  });
  const first = f.post("pending");
  await entered.promise;
  expect(await f.status("pending")).toEqual({ status: "uploading" });
  const retry = f.post("pending");
  const other = await f.grant();
  expect(await f.status("pending", other.token)).toEqual({ status: "unknown" });
  expect((await f.request("/attachments/drafts/pending", {}, "admin")).status).toBe(403);
  expect((await f.post("pending", "original", "renamed.txt")).status).toBe(409);
  released.release();
  const original = await (await first).json();
  expect((await retry).status).toBe(201);
  expect(await (await f.post("pending")).json()).toMatchObject({ id: original.id });
  expect((await f.post("pending", "different")).status).toBe(409);
  expect((await f.request(`/attachments/drafts/assets/${original.id}`, {}, other.token)).status).toBe(404);
  expect(f.server.store.attachments.listAttachments().filter(asset => asset.status === "ready")).toHaveLength(1);
});

it("stops a blocked upload when discarded and retains a failed attempt for explicit retry after request cancellation", async () => {
  const f = await fixture();
  for (const action of ["discard", "abort"] as const) {
    const reading = gate();
    let cancelled = false;
    const stop = new AbortController();
    const pending = f.request(`/attachments/drafts/${action}`, { method: "POST", duplex: "half",
      headers: { "x-vykor-filename": "original.txt", "content-type": "text/plain" }, signal: stop.signal,
      body: new ReadableStream<Uint8Array>({ pull() { reading.release(); }, cancel() { cancelled = true; } }, { highWaterMark: 0 }),
    } as RequestInit);
    await reading.promise;
    if (action === "discard") await f.request(`/attachments/drafts/${action}/discard`, { method: "POST" });
    else stop.abort();
    await pending;
    expect(cancelled).toBe(true);
    expect(await f.status(action)).toEqual({ status: action === "discard" ? "discarded" : "failed" });
    if (action === "abort") expect((await f.post(action)).status).toBe(201);
  }
});

it.each(["discard", "revoke"])("cleans a late successful import after %s without publishing it", async action => {
  const f = await fixture();
  const imported = gate(), released = gate();
  const actual = f.server.application.attachments.import.bind(f.server.application.attachments);
  vi.spyOn(f.server.application.attachments, "import").mockImplementationOnce(async input => {
    const asset = await actual(input); imported.release(); await released.promise; return asset;
  });
  const pending = f.post("late");
  await imported.promise;
  if (action === "discard") {
    expect(await (await f.request("/attachments/drafts/late/discard", { method: "POST" })).json()).toEqual({ status: "discarded" });
  } else {
    expect((await f.request(`/session-access/${f.owner.id}`, { method: "DELETE" }, "admin")).status).toBe(204);
  }
  released.release();
  expect((await pending).status).toBe(action === "revoke" ? 401 : 409);
  expect(f.server.store.attachments.listAttachments().filter(asset => asset.status === "ready")).toHaveLength(0);
  if (action === "discard") {
    expect(await f.status("late")).toEqual({ status: "discarded" });
    expect((await f.post("late")).status).toBe(409);
  } else expect((await f.request("/attachments/drafts/late")).status).toBe(401);
});

it("keeps a discard tombstone before upload and retries a verified failure with the original metadata", async () => {
  const f = await fixture();
  expect(await f.status("absent")).toEqual({ status: "unknown" });
  expect(await (await f.request("/attachments/drafts/absent/discard", { method: "POST" })).json()).toEqual({ status: "discarded" });
  expect((await f.post("absent")).status).toBe(409);
  vi.spyOn(f.server.application.attachments, "import").mockRejectedValueOnce(new Error("fixture storage failure"));
  expect((await f.post("failed")).status).toBe(500);
  expect(await f.status("failed")).toEqual({ status: "failed" });
  expect((await f.post("failed", "original", "renamed.txt")).status).toBe(409);
  expect((await f.post("failed")).status).toBe(201);
  expect(await f.status("failed")).toMatchObject({ status: "ready", asset: { displayName: "original.txt" } });
});

it("ends draft visibility with the original credential lifetime", async () => {
  const f = await fixture();
  const asset = await (await f.post("expires")).json();
  const clock = vi.spyOn(Date, "now").mockReturnValue(f.owner.expiresAt + 1);
  try {
    expect((await f.request("/attachments/drafts/expires")).status).toBe(401);
    expect((await f.request(`/attachments/drafts/assets/${asset.id}/content`)).status).toBe(401);
    expect((await f.post("expires")).status).toBe(401);
  } finally { clock.mockRestore(); }
});

it("reports a removed backing asset as discarded without accepting another upload under the same draft", async () => {
  const f = await fixture();
  const asset = await (await f.post("removed")).json();
  expect((await f.request(`/attachments/${asset.id}`, { method: "DELETE" }, "admin")).status).toBe(200);
  expect(await f.status("removed")).toEqual({ status: "discarded" });
  expect((await f.post("removed")).status).toBe(409);
});
