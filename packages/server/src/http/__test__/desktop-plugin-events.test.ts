import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CURRENT_PROTOCOL_VERSION, DESKTOP_CATALOG_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol";
import { createDefaultPluginService } from "../../application/default-services/extensions/plugin-service.js";
import { createDefaultSettingsService } from "../../application/default-services/configuration/settings-service.js";
import { VykorHttpServer } from "../server.js";

it("refreshes the desktop catalog on plugin changes and reconnect without recording session events", async () => {
  const root = await mkdtemp(join(tmpdir(), "vykor-desktop-events-"));
  vi.stubEnv("VYKOR_CONFIG_DIR", join(root, "config"));
  const sourcePath = join(root, "plugin");
  const settings = { model: "test", apiFormat: "anthropic" as const, permission: { mode: "default" as const }, maxTurns: 1 };
  const ref = { current: settings };
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), settings,
    services: { plugin: createDefaultPluginService(ref), settings: createDefaultSettingsService(ref) } });
  const stop = new AbortController();
  try {
    await server.application.ready();
    await mkdir(join(sourcePath, ".vykor-plugin"), { recursive: true });
    await writeFile(join(sourcePath, ".vykor-plugin/plugin.json"), JSON.stringify({ schemaVersion: 1, id: "test.events", name: "events", version: "1", components: { desktop: "./desktop.json" } }));
    await writeFile(join(sourcePath, "desktop.json"), JSON.stringify({ schemaVersion: 1, slots: {
      "appearance.theme": [{ id: "inter", title: "Inter", uiFont: "inter" }],
    } }));
    const headers = { [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION), "content-type": "application/json" };
    const cursor = server.store.conversations.latestEventSeq();
    const streamPath = `/plugins/desktop/changes?catalogVersion=${DESKTOP_CATALOG_VERSION}`;
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]);
    const stream = await server.app.request(streamPath, { headers, signal });
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    const installed = await server.app.request("/plugins/install-local", { method: "POST", headers,
      body: JSON.stringify({ cwd: root, sourcePath, scope: "user", approvedPermissions: ["desktop:render"] }) });
    expect(installed.status).toBe(200);
    const catalogPath = `/plugins/desktop?catalogVersion=${DESKTOP_CATALOG_VERSION}`;
    for (const endpoint of ["/plugins/desktop", "/plugins/desktop/changes"]) {
      for (const query of ["", `?catalogVersion=${DESKTOP_CATALOG_VERSION + 1}`]) {
        const incompatible = await server.app.request(endpoint + query, { headers });
        expect(incompatible.status).toBe(426);
        expect(await incompatible.json()).toMatchObject({ error: "desktop_catalog_version_mismatch", expected: DESKTOP_CATALOG_VERSION });
      }
    }
    const catalog = await (await server.app.request(catalogPath, { headers })).json();
    expect(catalog).toMatchObject({ catalogVersion: DESKTOP_CATALOG_VERSION, revision: 1, contributions: [{ id: "inter" }] });
    let revision = 1;
    for (const key of ["plugins.enabled", "plugins.uiEnabled"]) {
      for (const value of [false, true]) {
        const changed = await server.app.request("/settings", { method: "PATCH", headers, body: JSON.stringify({ path: key, value }) });
        expect(changed.status).toBe(200);
        const current = await (await server.app.request(catalogPath, { headers })).json();
        expect(current).toMatchObject({ revision: ++revision, contributions: value ? [{ id: "inter" }] : [] });
      }
    }
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    try {
      while (!text.includes('"revision":5')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += chunk.value;
      }
      expect(text).toContain('"revision":1');
      expect(text).toContain('"revision":5');
    } finally { await reader.cancel(); }
    const changedWhileOffline = await server.app.request("/settings", { method: "PATCH", headers,
      body: JSON.stringify({ path: "plugins.enabled", value: false }) });
    expect(changedWhileOffline.status).toBe(200);
    const reconnected = await server.app.request(streamPath, { headers, signal });
    const reconnectReader = reconnected.body!.pipeThrough(new TextDecoderStream()).getReader();
    try {
      expect((await reconnectReader.read()).value).toContain('"revision":6');
    } finally { await reconnectReader.cancel(); }
    const events = server.store.conversations.listEvents({ afterSeq: cursor }).filter(e => e.type === "plugin.desktop.changed");
    expect(events).toEqual([]);
  } finally {
    stop.abort();
    await server.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
