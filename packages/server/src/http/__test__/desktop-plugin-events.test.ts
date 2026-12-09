import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { createDefaultNodeAgent } from "@vykor/agent-runtime";
import type { DesktopContributionCatalog } from "@vykor/plugin-contracts/desktop";
import { CURRENT_PROTOCOL_VERSION, DESKTOP_CATALOG_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { createDefaultPluginService } from "../../application/default-services/extensions/plugin-service.js";
import { createDefaultSettingsService } from "../../application/default-services/configuration/settings-service.js";
import { openDesktopDocument } from "./desktop-document-fixture.js";
import { VykorHttpServer } from "../server.js";

async function readThroughRevision(stream: Response, revision: number): Promise<string> {
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  const timer = setTimeout(() => { void reader.cancel().catch(() => {}); }, 5_000);
  const expected = `"revision":${revision}`;
  let text = "";
  try {
    while (!text.includes(expected)) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += chunk.value;
    }
    expect(text).toContain(expected);
    return text;
  } finally {
    clearTimeout(timer);
    await reader.cancel();
  }
}

it("disables a static desktop plugin while an ordinary model reply is running", async () => {
  const root = await mkdtemp(join(tmpdir(), "vykor-desktop-disable-"));
  const cwd = join(root, "project");
  const token = "desktop-disable-test";
  const pluginId = "example.session-records";
  const sourcePath = fileURLToPath(new URL("../../../../../examples/plugins/session-records", import.meta.url));
  const provider = "test-gateway";
  const model = "test-model";
  const settings = {
    model, provider, apiFormat: "openai" as const, permission: { mode: "ask" as const }, maxTurns: 1,
    memory: { enabled: false }, sandbox: { enabled: false },
    customProviders: [{ id: provider, displayName: "Fixture", baseUrl: "https://gateway.invalid/v1", apiFormat: "openai" as const,
      models: [{ id: model, displayName: "Test" }] }],
  };
  await mkdir(cwd);
  vi.stubEnv("VYKOR_CONFIG_DIR", join(root, "config"));
  vi.stubEnv("VYKOR_DISABLE_MODELS_FETCH", "1");
  const resumeReply = Promise.withResolvers<void>();
  let replying = false;
  const server = new VykorHttpServer({
    storePath: join(root, "sessions.db"), token, settings, logger: () => {}, deferBackgroundActivation: true,
    services: { plugin: createDefaultPluginService({ current: settings }) },
    async createAgent({ options }) {
      const agent = await createDefaultNodeAgent({ ...options, client: { async *streamMessage() {
        replying = true;
        await resumeReply.promise;
        yield { type: "text_delta", delta: "Reply after the desktop plugin is disabled" };
        yield { type: "complete", stopReason: "end_turn" };
      } } });
      return { agent, host: agent.host };
    },
  });
  const call = (path: string, body?: object, credential = token, extraHeaders?: Record<string, string>) => server.app.request(path, {
    ...(body && { method: "POST", body: JSON.stringify(body) }),
    headers: { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: `Bearer ${credential}`,
      "content-type": "application/json", ...extraHeaders },
  });
  let document: Awaited<ReturnType<typeof openDesktopDocument>> | undefined;
  try {
    const { url } = await server.listen();
    const installed = await call("/plugins/install-local", { cwd, sourcePath, scope: "user", approvedPermissions: [
      "desktop:render", "desktop:nativeComponent", "desktop:session.readSummary", "desktop:session.readContent",
      "desktop:navigation.revealMessage", "desktop:composer.insert",
    ] });
    expect(installed.status, await installed.text()).toBe(200);
    const grant = await call("/session-access", { readDesktopExtensions: true });
    expect(grant.status).toBe(201);
    const credential = (await grant.json() as { token: string }).token;
    const catalogPath = `/plugins/desktop?catalogVersion=${DESKTOP_CATALOG_VERSION}`;
    const before = await (await call(catalogPath, undefined, credential)).json() as DesktopContributionCatalog;
    const recordView = before.contributions.find(entry => entry.id === "records" && entry.pluginId === pluginId)!;
    expect(recordView.html).toBeDefined();
    const html = (revision: number) => `/plugins/${pluginId}/desktop/resources/${encodeURIComponent(recordView.html!.resourceId)}` +
      `?scope=user&expectedPackageDigest=${recordView.packageDigest}&revision=${revision}`;
    expect((await call(html(before.revision), undefined, credential)).status).toBe(200);

    const project = await server.application.projects.inspect(cwd);
    const session = server.store.sessions.create({ id: randomUUID(), projectId: project.id, cwd, model,
      metadata: { runtime: { provider, model } },
    });
    document = await openDesktopDocument(url, token, "vykor-desktop://app", [project.id]);
    const submitted = await call(`/sessions/${session.id}/prompts`, { libraryID: server.store.libraryId,
      id: `ordinary-${randomUUID()}`, items: [{ type: "text", text: "Answer an ordinary question" }],
    }, token, document.headers);
    const receipt = await submitted.json() as { runID: string };
    expect(submitted.status, JSON.stringify(receipt)).toBe(202);
    await vi.waitFor(() => {
      const state = server.store.runs.getRun(receipt.runID);
      expect(replying || state?.status === "failed", state?.error).toBe(true);
    }, { timeout: 10_000 });
    const activeRun = server.store.runs.getRun(receipt.runID);
    expect(activeRun?.status, activeRun?.error).toBe("running");

    const disabled = await call(`/plugins/${pluginId}/disable`, { cwd });
    expect(disabled.status, await disabled.text()).toBe(200);
    expect(server.store.runs.getRun(receipt.runID)?.status).toBe("running");
    expect(server.store.runs.getRun(receipt.runID)?.metadata.pluginSelection).toMatchObject({ pluginIds: [] });
    const after = await (await call(catalogPath, undefined, credential)).json() as DesktopContributionCatalog;
    expect(after.revision).toBeGreaterThan(before.revision);
    expect(after.contributions.some(entry => entry.pluginId === pluginId)).toBe(false);
    for (const revision of [before.revision, after.revision])
      expect((await call(html(revision), undefined, credential)).status).toBe(409);

    resumeReply.resolve();
    await expect(server.application.runControl.awaitRun(session.id, receipt.runID, { timeoutMs: 10_000 }))
      .resolves.toMatchObject({ status: "completed" });
    expect(server.store.conversations.listMessageParts(session.id)).toContainEqual(expect.objectContaining({
      type: "text", text: "Reply after the desktop plugin is disabled",
    }));
  } finally {
    resumeReply.resolve();
    try { await document?.close(); await server.close(); }
    finally { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); }
  }
}, 30_000);

it("limits desktop reads and sends the current revision even if the change preceded subscription", async () => {
  const root = await mkdtemp(join(tmpdir(), "vykor-scoped-desktop-"));
  const origin = "http://127.0.0.1:44100";
  const otherOrigin = "http://127.0.0.1:44101";
  const instance = "test-instance";
  vi.stubEnv("VYKOR_CONFIG_DIR", join(root, "config"));
  const settings = { model: "test", apiFormat: "anthropic" as const, permission: { mode: "default" as const }, maxTurns: 1 };
  const plugin = createDefaultPluginService({ current: settings });
  const server = new VykorHttpServer({
    storePath: join(root, "sessions.db"), token: instance, allowedOrigins: [origin, otherOrigin],
    settings, services: { plugin }, logger: () => {},
  });
  const stop = new AbortController();
  const call = (path: string, token: string, init: RequestInit = {}) => server.app.request(path, {
    ...init, headers: {
      [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
      "content-type": "application/json", authorization: `Bearer ${token}`, ...init.headers,
    },
  });
  const issue = async (body: object) => {
    const response = await call("/session-access", instance, { method: "POST", body: JSON.stringify(body) });
    expect(response.status).toBe(201);
    return await response.json() as { id: string; token: string; readDesktopExtensions?: boolean };
  };
  const source = join(root, "source");
  const pluginId = "test.scoped";
  const catalogPath = `/plugins/desktop?catalogVersion=${DESKTOP_CATALOG_VERSION}`;
  const revisionsPath = "/plugins/desktop/revisions";
  try {
    await server.application.ready();
    await mkdir(join(source, ".vykor-plugin"), { recursive: true });
    await writeFile(join(source, ".vykor-plugin/plugin.json"), JSON.stringify({
      schemaVersion: 1, id: pluginId, name: "scoped", version: "1", components: { desktop: "./desktop.json" },
    }));
    await writeFile(join(source, "desktop.json"), JSON.stringify({ schemaVersion: 1, slots: {
      "shell.floating": [{ id: "clock", title: "Clock", html: "./clock.html" }],
    } }));
    await writeFile(join(source, "clock.html"), "<!doctype html><title>时钟</title>");
    const installed = await call("/plugins/install-local", instance, { method: "POST", body: JSON.stringify({
      cwd: root, sourcePath: source, scope: "user", approvedPermissions: ["desktop:render"],
    }) });
    expect(installed.status, await installed.text()).toBe(200);
    const legacy = await issue({ origin });
    const grant = await issue({ origin, readDesktopExtensions: true });
    const browser = (path: string, token = grant.token, init: RequestInit = {}) => call(path, token, {
      ...init, headers: { origin, ...init.headers },
    });
    expect((await browser(catalogPath, legacy.token)).status).toBe(403);
    expect((await browser(revisionsPath, legacy.token)).status).toBe(403);
    expect(grant.readDesktopExtensions).toBe(true);
    expect((await browser(catalogPath, grant.token, { headers: { origin: "null" } })).status).toBe(403);
    expect((await browser(catalogPath, grant.token, { headers: { origin: otherOrigin } })).status).toBe(403);
    for (const path of ["/plugins", "/events/stream", "/settings"]) {
      expect((await browser(path)).status, path).toBe(403);
    }
    expect((await browser(`/plugins/${pluginId}/disable`, grant.token, { method: "POST" })).status).toBe(403);
    const reply = await browser(catalogPath);
    expect(reply.status).toBe(200);
    expect(reply.headers.get("cache-control")).toBe("no-store");
    const catalog = await reply.json();
    expect(catalog).toMatchObject({ revision: 1, contributions: [{ id: "clock", pluginId }] });
    expect(JSON.stringify(catalog)).not.toContain("clock.html");
    expect(JSON.stringify(catalog)).not.toContain(JSON.stringify(root).slice(1, -1));
    const entry = catalog.contributions[0];
    const prefix = `/plugins/${pluginId}/desktop/resources`;
    const query = `scope=user&expectedPackageDigest=${entry.packageDigest}&revision=1`;
    const resource = `${prefix}/clock%3Ahtml?${query}`;
    expect((await browser(resource, legacy.token)).status).toBe(403);
    expect(await (await browser(resource)).json()).toMatchObject({
      bytesBase64: Buffer.from("<!doctype html><title>时钟</title>").toString("base64"),
    });
    for (const path of [resource.replace("scope=user", "scope=managed"),
      resource.replace(entry.packageDigest, "0".repeat(64)), `${prefix}/forged%3Ahtml?${query}`]) {
      expect((await browser(path)).status, path).toBe(409);
    }
    for (const path of [resource.replace("revision=1", "revision=-1"), `${prefix}/..%2Fclock%3Ahtml?${query}`]) {
      expect((await browser(path)).status, path).toBe(400);
    }
    const setEnabled = (enabled: boolean) => call(`/plugins/${pluginId}/${enabled ? "enable" : "disable"}`, instance, {
      method: "POST", body: JSON.stringify({ cwd: root }),
    });
    expect((await setEnabled(false)).status).toBe(200);
    expect(await (await browser(catalogPath)).json()).toEqual({ catalogVersion: DESKTOP_CATALOG_VERSION, revision: 2, contributions: [], settingsByPlugin: {} });
    const stream = await browser(revisionsPath, grant.token, { signal: stop.signal });
    expect(stream.status).toBe(200);
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    expect((await reader.read()).value).toContain('data: {"revision":2}');
    server.application.events.broadcastEvent(server.store.conversations.appendEvent({
      type: "scheduled.run.created", payload: { run: { private: true } },
    }));
    expect((await setEnabled(true)).status).toBe(200);
    const change = (await reader.read()).value;
    expect(change).toContain('data: {"revision":3}');
    expect(change).not.toContain("private");
    expect((await browser(resource)).status).toBe(409);
    expect((await browser(resource.replace("revision=1", "revision=3"))).status).toBe(200);
    const entered = Promise.withResolvers<void>();
    const unblock = Promise.withResolvers<void>();
    const read = plugin.desktopCatalog!;
    vi.spyOn(plugin, "desktopCatalog").mockImplementationOnce(async () => {
      const result = await read();
      entered.resolve();
      await unblock.promise;
      return result;
    });
    const pending = browser(catalogPath);
    await entered.promise;
    expect((await call(`/session-access/${grant.id}`, instance, { method: "DELETE" })).status).toBe(204);
    const nextGrant = await issue({ origin, readDesktopExtensions: true });
    unblock.resolve();
    expect((await pending).status).toBe(401);
    expect((await reader.read()).done).toBe(true);
    expect((await browser(catalogPath, nextGrant.token)).status).toBe(200);
    const active = await browser(revisionsPath, nextGrant.token, { signal: stop.signal });
    const changes = active.body!.pipeThrough(new TextDecoderStream()).getReader();
    expect((await changes.read()).value).toContain('data: {"revision":3}');

    const currentResource = resource.replace("revision=1", "revision=3");
    const resourceEntered = Promise.withResolvers<void>();
    const resourceReleased = Promise.withResolvers<void>();
    const readResource = plugin.desktopResource!;
    vi.spyOn(plugin, "desktopResource").mockImplementationOnce(async input => {
      const result = await readResource(input);
      resourceEntered.resolve();
      await resourceReleased.promise;
      return result;
    });
    const pendingResource = browser(currentResource, nextGrant.token);
    await resourceEntered.promise;
    const remove = await call(`/plugins/${pluginId}`, instance, { method: "DELETE", body: JSON.stringify({ cwd: root }) });
    expect(remove.status).toBe(200);
    resourceReleased.resolve();
    expect((await pendingResource).status).toBe(409);
    expect((await changes.read()).value).toContain('data: {"revision":4}');

    const shortGrant = await issue({ origin, ttlSeconds: 1, readDesktopExtensions: true });
    const shortStream = await browser(revisionsPath, shortGrant.token);
    const expires = shortStream.body!.getReader();
    const baseline = await expires.read();
    expect(new TextDecoder().decode(baseline.value)).toContain('data: {"revision":4}');
    expect((await expires.read()).done).toBe(true);
    expect((await browser(catalogPath, shortGrant.token)).status).toBe(401);
    expect((await browser(catalogPath, nextGrant.token)).status).toBe(200);
    await server.close();
    expect((await changes.read()).done).toBe(true);
  } finally {
    stop.abort();
    await server.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it("reads an approved native composer component through the scoped resource route", async () => {
  const root = await mkdtemp(join(tmpdir(), "vykor-scoped-component-"));
  vi.stubEnv("VYKOR_CONFIG_DIR", join(root, "config"));
  const sourcePath = join(root, "source");
  const settings = { model: "test", apiFormat: "anthropic" as const, permission: { mode: "default" as const }, maxTurns: 1 };
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token: "instance", settings,
    services: { plugin: createDefaultPluginService({ current: settings }) }, logger: () => {} });
  const call = (path: string, token = "instance", body?: object) => server.app.request(path, {
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    headers: { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), authorization: `Bearer ${token}`, "content-type": "application/json" },
  });
  try {
    await server.application.ready();
    await mkdir(join(sourcePath, ".vykor-plugin"), { recursive: true });
    await writeFile(join(sourcePath, ".vykor-plugin/plugin.json"), JSON.stringify({
      schemaVersion: 1, id: "test.component", name: "component", version: "1", components: { desktop: "./desktop.json" },
      permissions: { desktop: ["nativeComponent"] },
    }));
    await writeFile(join(sourcePath, "desktop.json"), JSON.stringify({ schemaVersion: 1, slots: {
      "composer.toolbar.right": [{ id: "timer", title: "Timer", component: "./timer.js" }],
    } }));
    const code = "export default function Timer() { return '时钟' }";
    await writeFile(join(sourcePath, "timer.js"), code);
    const install = { cwd: root, sourcePath, scope: "user", approvedPermissions: ["desktop:render"] };
    expect((await call("/plugins/install-local", "instance", install)).status).toBe(400);
    const installed = await call("/plugins/install-local", "instance", {
      ...install, approvedPermissions: ["desktop:render", "desktop:nativeComponent"],
    });
    expect(installed.status, await installed.text()).toBe(200);
    const grant = await (await call("/session-access", "instance", { projectIds: [], readDesktopExtensions: true })).json();
    const catalog = await (await call(`/plugins/desktop?catalogVersion=${DESKTOP_CATALOG_VERSION}`, grant.token)).json();
    const entry = catalog.contributions[0];
    expect(entry).toMatchObject({ id: "timer", approvedCapabilities: ["desktop:render", "desktop:nativeComponent"] });
    const resource = `/plugins/test.component/desktop/resources/timer%3Acomponent?scope=user&expectedPackageDigest=${entry.packageDigest}&revision=${catalog.revision}`;
    const read = await call(resource, grant.token);
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ mimeType: "text/javascript", bytesBase64: Buffer.from(code).toString("base64") });
    expect((await call("/plugins/test.component/disable", "instance", { cwd: root })).status).toBe(200);
    expect((await call(resource, grant.token)).status).toBe(409);
  } finally {
    await server.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it("refreshes the desktop catalog on plugin changes and reconnect without recording session events", async () => {
  const root = await mkdtemp(join(tmpdir(), "vykor-desktop-events-"));
  vi.stubEnv("VYKOR_CONFIG_DIR", join(root, "config"));
  const sourcePath = join(root, "plugin");
  const settings = { model: "test", apiFormat: "anthropic" as const, permission: { mode: "default" as const }, maxTurns: 1 };
  const ref = { current: settings };
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token: "instance", settings,
    services: { plugin: createDefaultPluginService(ref), settings: createDefaultSettingsService(ref) } });
  const stop = new AbortController();
  try {
    await server.application.ready();
    await mkdir(join(sourcePath, ".vykor-plugin"), { recursive: true });
    await writeFile(join(sourcePath, ".vykor-plugin/plugin.json"), JSON.stringify({ schemaVersion: 1, id: "test.events", name: "events", version: "1", components: { desktop: "./desktop.json" } }));
    await writeFile(join(sourcePath, "desktop.json"), JSON.stringify({ schemaVersion: 1, slots: {
      "appearance.theme": [{ id: "inter", title: "Inter", uiFont: "inter" }],
    } }));
    const headers = { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
      "content-type": "application/json", authorization: "Bearer instance" };
    const grant = await server.app.request("/session-access", {
      method: "POST", headers, body: JSON.stringify({ readDesktopExtensions: true }),
    });
    expect(grant.status).toBe(201);
    const { token } = await grant.json() as { token: string };
    const extensionHeaders = { ...headers, authorization: `Bearer ${token}` };
    const cursor = server.store.conversations.latestEventSeq();
    const streamPath = "/plugins/desktop/revisions";
    const checkpoint = vi.spyOn(server.store.conversations, "latestEventSeq").mockImplementation(() => {
      throw new Error("session event cursor unavailable");
    });
    const stream = await server.app.request(streamPath, { headers: extensionHeaders, signal: stop.signal });
    expect(checkpoint).not.toHaveBeenCalled();
    checkpoint.mockRestore();
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    const installed = await server.app.request("/plugins/install-local", { method: "POST", headers,
      body: JSON.stringify({ cwd: root, sourcePath, scope: "user", approvedPermissions: ["desktop:render"] }) });
    expect(installed.status).toBe(200);
    const catalogPath = `/plugins/desktop?catalogVersion=${DESKTOP_CATALOG_VERSION}`;
    for (const query of ["", `?catalogVersion=${DESKTOP_CATALOG_VERSION + 1}`]) {
      const incompatible = await server.app.request("/plugins/desktop" + query, { headers: extensionHeaders });
      expect(incompatible.status).toBe(426);
      expect(await incompatible.json()).toMatchObject({ error: "desktop_catalog_version_mismatch", expected: DESKTOP_CATALOG_VERSION });
    }
    const catalog = await (await server.app.request(catalogPath, { headers: extensionHeaders })).json();
    expect(catalog).toMatchObject({ catalogVersion: DESKTOP_CATALOG_VERSION, revision: 1, contributions: [{ id: "inter" }] });
    let revision = 1;
    for (const key of ["plugins.enabled", "plugins.uiEnabled"]) {
      for (const value of [false, true]) {
        const changed = await server.app.request("/settings", { method: "PATCH", headers, body: JSON.stringify({ path: key, value }) });
        expect(changed.status).toBe(200);
        const current = await (await server.app.request(catalogPath, { headers: extensionHeaders })).json();
        expect(current).toMatchObject({ revision: ++revision, contributions: value ? [{ id: "inter" }] : [] });
      }
    }
    expect(await readThroughRevision(stream, 5)).toContain('"revision":1');
    const changedWhileOffline = await server.app.request("/settings", { method: "PATCH", headers,
      body: JSON.stringify({ path: "plugins.enabled", value: false }) });
    expect(changedWhileOffline.status).toBe(200);
    const reconnected = await server.app.request(streamPath, { headers: extensionHeaders, signal: stop.signal });
    await readThroughRevision(reconnected, 6);
    const events = server.store.conversations.listEvents({ afterSeq: cursor }).filter(e => e.type === "plugin.desktop.changed");
    expect(events).toEqual([]);
  } finally {
    stop.abort();
    await server.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
