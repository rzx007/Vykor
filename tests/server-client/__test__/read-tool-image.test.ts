import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { VykorClient } from "@rzx/client";
import { resolveUserDataPaths } from "@vykor/host-config/paths";
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER, type SessionAccessGrant } from "@vykor/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { VykorHttpServer } from "../../../packages/server/src/http/server.js";
import { createAttachmentReadTool } from "../../../packages/server/src/application/attachments/tools/attachment-read-tool.js";
import { createAttachmentImageReader, createAttachmentTextReader } from "../../../packages/server/src/application/attachments/tools/attachment-access.js";
import { createFileReadTool } from "../../../packages/tools/src/file/read.js";

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, open: vi.fn(actual.open) };
});

const png = readFileSync(new URL("../../../packages/domain-contracts/src/attachments/__test__/fixtures/solid-1x1.png", import.meta.url));
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  try { for (const close of cleanup.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "vykor-read-image-"));
  const dataRoot = join(root, "daemon");
  vi.stubEnv("VYKOR_CONFIG_DIR", dataRoot);
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token: "image-admin", logger: () => {} });
  cleanup.push(async () => { await server.close(); rmSync(root, { recursive: true, force: true }); });
  const { url } = await server.listen();
  async function setup(id: string) {
    const cwd = join(root, id);
    mkdirSync(cwd);
    return await server.application.projects.inspect(cwd);
  }
  const visible = await setup("visible");
  const hidden = await setup("hidden");
  const session = server.store.sessions.create({ id: "session/% 图", cwd: visible.path, projectId: visible.id, model: "test" });
  const sibling = server.store.sessions.create({ id: "sibling", cwd: visible.path, projectId: visible.id, model: "test" });
  const other = server.store.sessions.create({ id: "other", cwd: hidden.path, projectId: hidden.id, model: "test" });
  const imagePath = join(root, "images", "image.png");
  mkdirSync(dirname(imagePath));
  writeFileSync(imagePath, png);
  const content = (path = imagePath, mediaType = "image/png") => ({
    content: [{ type: "image", source: { type: "file", path, mediaType } }],
  });
  function save(sessionID = session.id, input: Partial<Parameters<typeof server.store.conversations.upsertMessagePart>[0]> = {}) {
    const message = server.store.conversations.createMessage({ sessionId: sessionID, role: "assistant" });
    const part = server.store.conversations.upsertMessagePart({
      id: "image/% 图 " + message.id, sessionId: sessionID, messageId: message.id,
      type: "tool", toolName: "Read", status: "completed", isError: false, output: content(), ...input,
    });
    return { sessionID, messageID: message.id, partID: part.id };
  }
  const endpoint = ({ sessionID, messageID, partID }: ReturnType<typeof save>) =>
    `/sessions/${encodeURIComponent(sessionID)}/messages/${encodeURIComponent(messageID)}/parts/${encodeURIComponent(partID)}/image`;
  const request = (path: string, token = "image-admin", init: RequestInit = {}) => fetch(url + path, {
    ...init, headers: { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
      authorization: `Bearer ${token}`, "content-type": "application/json", ...init.headers },
  });
  async function grant(ttlSeconds = 900) {
    const response = await request("/session-access", undefined, {
      method: "POST", body: JSON.stringify({ projectIds: [visible.id], ttlSeconds }),
    });
    expect(response.status).toBe(201);
    return await response.json() as SessionAccessGrant;
  }
  const owner = await grant();
  const client = (token = owner.token, fetchImpl?: typeof fetch) => new VykorClient({ baseUrl: url, token, fetch: fetchImpl });
  return { server, root, dataRoot, session, sibling, other, imagePath, content, save, endpoint, request, grant, owner, client };
}

it("serves a saved Read image through the scoped SDK as a private raw response", async () => {
  const f = await fixture();
  let received: Response | undefined;
  const client = f.client(undefined, async (input, init) => {
    const response = await fetch(input, init);
    if (new URL(String(input)).pathname.endsWith("/image")) received = response;
    return response;
  });
  const response = await client.session.messagePartImage(f.save());
  expect(response).toBe(received);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("image/png");
  expect(response.headers.get("content-length")).toBe(String(png.length));
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
  expect((await client.protocol.capabilities()).features.scopedSessionReads).toBe(3);
});

it("preserves the real attachment Read name through the saved part and ordinary SDK", async () => {
  const f = await fixture();
  const attachments = f.server.application.attachments;
  const store = f.server.store;
  const asset = await attachments.import({ displayName: "结构图.png", content: new Blob([new Uint8Array(png)]).stream() });
  store.conversationTransactions.admitPrompt({
    id: "attachment-input", sessionId: f.session.id, content: "", attachments: [{ assetId: asset.id }],
  });
  const tool = createAttachmentReadTool({
    defaultTool: createFileReadTool(),
    authorizationSessions: { resolve: id => id },
    attachmentReader: createAttachmentTextReader({ store: store.conversations, attachments }),
    attachmentImageReader: createAttachmentImageReader({ store: store.conversations, attachments }),
    supportsImageInput: async () => true,
  });
  const input = { file_path: `attachment://${asset.id}/misleading.txt` };
  const output = await tool.execute(input, { sessionId: f.session.id, cwd: f.session.cwd });
  const ids = f.save(f.session.id, { input, output });
  const client = f.client();
  const detail = await client.session.messagePart(ids);
  expect(detail.output).toMatchObject({
    metadata: { attachmentReadImage: { assetId: asset.id, displayName: "结构图.png" } },
    content: [{ type: "image", source: { type: "file", path: expect.stringContaining(asset.sha256!) } }],
  });
  const response = await client.session.messagePartImage(ids);
  expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
});

it("serves a successful Read saved as a legacy tool result", async () => {
  const f = await fixture();
  const response = await f.client().session.messagePartImage(f.save(undefined, { type: "tool_result" }));
  expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
});

it("keeps legacy reads on daemon version 2 without falling back for an image", async () => {
  const f = await fixture();
  const paths: string[] = [];
  const client = f.client(undefined, async (input, init) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    const response = await fetch(input, init);
    if (path !== "/capabilities") return response;
    const capabilities = await response.json();
    return Response.json({ ...capabilities, features: { ...capabilities.features, scopedSessionReads: 2 } });
  });
  const target = f.save();
  await expect(client.session.messagePart(target)).resolves.toMatchObject({ id: target.partID });
  await expect(client.session.messagePartImage(target)).rejects.toMatchObject({ status: 426 });
  expect(paths).toEqual(["/capabilities", f.endpoint(target).slice(0, -"/image".length)]);
});

it("limits the image subresource to the three saved IDs and the existing read scope", async () => {
  const f = await fixture();
  const own = f.save(), sibling = f.save(f.sibling.id), other = f.save(f.other.id);
  const client = f.client();
  await expect(client.session.messagePartImage(other)).rejects.toMatchObject({ status: 403 });
  for (const target of [
    { ...sibling, sessionID: own.sessionID },
    { ...own, messageID: sibling.messageID },
    { ...own, partID: sibling.partID },
  ]) await expect(client.session.messagePartImage(target)).rejects.toMatchObject({ status: 404 });
  const path = f.endpoint(own);
  await expect(f.client("image-admin").session.messagePartImage(own)).rejects.toMatchObject({ status: 403 });
  expect((await f.request(path)).status).toBe(403);
  expect((await f.request(path + "?path=" + encodeURIComponent(f.imagePath), f.owner.token)).status).toBe(400);
  expect((await f.request(path, f.owner.token, { method: "POST" })).status).toBe(403);
  expect((await f.request(path + "/other", f.owner.token)).status).toBe(403);
});

it("reports oversized and unsupported images distinctly to the SDK", async () => {
  const f = await fixture();
  const oversized = join(f.root, "oversized.png");
  writeFileSync(oversized, png);
  await fs.truncate(oversized, 10 * 1024 * 1024 + 1);
  const client = f.client();
  await expect(client.session.messagePartImage(f.save(undefined, { output: f.content(oversized) })))
    .rejects.toMatchObject({ status: 413, message: "Read image exceeds preview limits" });
  const invalid = join(f.root, "invalid.png");
  writeFileSync(invalid, "not an image");
  await expect(client.session.messagePartImage(f.save(undefined, { output: f.content(invalid) })))
    .rejects.toMatchObject({ status: 415, message: "Read image format is unsupported" });
});

it("rejects other tool and failed records without leaking filesystem diagnostics", async () => {
  const f = await fixture();
  for (const target of [
    f.save(undefined, { toolName: "Write" }),
    f.save(undefined, { type: "text" }),
    f.save(undefined, { status: "failed" }),
    f.save(undefined, { isError: true }),
    f.save(undefined, { output: { ...f.content(), isError: true } }),
    f.save(undefined, { output: f.content(join(f.root, "private-missing.png")) }),
  ]) {
    const response = await f.request(f.endpoint(target), f.owner.token);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Read image unavailable" });
  }
});

it("serves an extensionless attachment and maps historical paths using the daemon's original root", async () => {
  const f = await fixture();
  const blobPath = join(f.root, "attachment-blob");
  writeFileSync(blobPath, png);
  const target = f.save(undefined, { output: f.content(blobPath) });
  expect(Buffer.from(await (await f.client().session.messagePartImage(target)).arrayBuffer())).toEqual(png);

  const historical = join(f.root, "old-root", "workspaces");
  const moved = join(f.dataRoot, "workspaces");
  mkdirSync(moved, { recursive: true });
  const mapPath = resolveUserDataPaths(f.dataRoot).pathMapFilePath;
  mkdirSync(dirname(mapPath), { recursive: true });
  writeFileSync(mapPath, JSON.stringify({ version: 1, moves: [{ kind: "workspace", from: historical, to: moved }] }));
  writeFileSync(join(moved, "only-in-current-root.png"), png);
  const movedPart = f.save(undefined, { output: f.content(join(historical, "only-in-current-root.png")) });
  vi.stubEnv("VYKOR_CONFIG_DIR", join(f.root, "unrelated-root"));
  expect(Buffer.from(await (await f.client().session.messagePartImage(movedPart)).arrayBuffer())).toEqual(png);
});

it("checks Agent image ownership against the saved parent task", async () => {
  const f = await fixture();
  const parent = f.session;
  const taskID = "task/% 图";
  for (const id of ["real-child", "unrelated-child"]) f.server.store.sessions.create({
    id, parentId: parent.id, cwd: parent.cwd, projectId: parent.projectId, model: "test", metadata: { childId: taskID },
  });
  const task = f.server.store.runs.createSessionTask({
    id: taskID, sessionId: parent.id, childSessionId: "real-child", type: "agent", description: "Read", cwd: parent.cwd,
  });
  const target = f.save("real-child");
  const agent = { parentSessionID: parent.id, taskID: task.id };
  const client = f.client();
  await expect(client.session.messagePartImage(target)).rejects.toMatchObject({ status: 403 });
  await expect(client.session.messagePartImage({ ...f.save("unrelated-child"), agent })).rejects.toMatchObject({ status: 403 });
  await expect(client.session.messagePartImage({ ...target, agent: { ...agent, parentSessionID: f.other.id } })).rejects.toMatchObject({ status: 403 });
  expect(Buffer.from(await (await client.session.messagePartImage({ ...target, agent })).arrayBuffer())).toEqual(png);
});

it.each(["record", "file", "parent directory", "revoke", "expire", "cancel"] as const)("discards bytes after %s changes during a read", async action => {
  const f = await fixture();
  let imagePath = f.imagePath;
  if (action === "parent directory") {
    // Windows cannot rename a directory containing the opened file. Move its junction instead.
    const viewDirectory = join(f.root, "image-view");
    await fs.symlink(dirname(imagePath), viewDirectory, process.platform === "win32" ? "junction" : "dir");
    imagePath = join(viewDirectory, "image.png");
  }
  const target = f.save(undefined, { output: f.content(imagePath) });
  const grant = action === "expire" ? await f.grant(1) : f.owner;
  const blocked = deferred(), release = deferred(), closed = deferred();
  cleanup.push(async () => release.resolve());
  const real = await vi.importActual<typeof fs>("node:fs/promises");
  vi.mocked(fs.open).mockImplementation(async (...args) => {
    const handle = await real.open(...args);
    if (args[0] !== imagePath) return handle;
    const read = handle.read.bind(handle);
    const close = handle.close.bind(handle);
    vi.spyOn(handle, "read").mockImplementation(async (...parameters: Parameters<typeof handle.read>) => {
      const result = await Reflect.apply(read, handle, parameters);
      blocked.resolve();
      await release.promise;
      return result;
    });
    vi.spyOn(handle, "close").mockImplementation(async () => { await close(); closed.resolve(); });
    return handle;
  });
  cleanup.push(async () => { vi.mocked(fs.open).mockImplementation(real.open); });
  const controller = new AbortController();
  const pending = f.client(grant.token).session.messagePartImage(target, { signal: controller.signal }).then(
    async response => ({ status: response.status, body: await response.arrayBuffer() }),
    (error: unknown) => error,
  );
  expect(await Promise.race([blocked.promise.then(() => "blocked"), pending])).toBe("blocked");
  if (action === "record") f.server.store.conversations.upsertMessagePart({
    id: target.partID, sessionId: target.sessionID, messageId: target.messageID, type: "tool",
    status: "completed", toolName: "Read", output: f.content(join(f.root, "replacement.png")),
  });
  if (action === "file") writeFileSync(f.imagePath, Buffer.concat([png, Buffer.from([0])]));
  if (action === "parent directory") {
    const directory = dirname(imagePath);
    await fs.rename(directory, join(f.root, "images-before-read"));
    await fs.mkdir(directory);
    const replacement = new URL("../../../packages/domain-contracts/src/attachments/__test__/fixtures/solid-11x7.png", import.meta.url);
    await fs.copyFile(replacement, imagePath);
  }
  if (action === "revoke") expect((await f.request(`/session-access/${grant.id}`, undefined, { method: "DELETE" })).status).toBe(204);
  if (action === "expire") await expect.poll(async () => (await f.request("/session-sidebar/library", grant.token)).status, { timeout: 2500 }).toBe(401);
  if (action === "cancel") {
    controller.abort();
    expect(await pending).toMatchObject({ name: "AbortError" });
  }
  release.resolve();
  if (action !== "cancel") expect(await pending).toMatchObject({ status: action === "revoke" || action === "expire" ? 401 : 404 });
  await closed.promise;
}, 10_000);
