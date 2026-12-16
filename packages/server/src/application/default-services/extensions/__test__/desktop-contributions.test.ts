import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getInstalledPluginStorePath } from "@vykor/host-config";
import { readInstalledPluginStore, subscribeInstalledPluginChanges, updateInstalledPluginStore } from "@vykor/plugins";
import type { DesktopContributionEntry } from "@vykor/plugin-contracts/desktop";
import { createDefaultPluginService } from "../plugin-service.js";
import * as installedPlugins from "@vykor/plugins";

let root: string;
const id = "example.desktop";
const fields = [{ id: "compact", type: "boolean", title: "Compact", default: false }];
const html = Buffer.from("<!doctype html><title>桌面</title>");
const settings = { current: { model: "test", apiFormat: "anthropic" as const, maxTurns: 1, permission: {mode: "default" as const}, plugins: { enabled: true, uiEnabled: true } } };
const service = createDefaultPluginService(settings);
let revisionChanges: number[];
let stop: () => void;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "vykor-desktop-catalog-"));
  vi.stubEnv("VYKOR_CONFIG_DIR", join(root, "config"));
  settings.current.plugins.enabled = true;
  settings.current.plugins.uiEnabled = true;
  revisionChanges = [];
  stop = subscribeInstalledPluginChanges(getInstalledPluginStorePath(), revision => revisionChanges.push(revision));
});
afterEach(async () => { stop(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

async function install(version = "1", includeTool = false, approved?: string[], pluginId = id) {
  const sourcePath = join(root, pluginId);
  await mkdir(join(sourcePath, ".vykor-plugin"), { recursive: true });
  await writeFile(join(sourcePath, ".vykor-plugin/plugin.json"), JSON.stringify({ schemaVersion: 1, id: pluginId, name: "desktop", version,
    components: { desktop: "./desktop.json", ...(includeTool ? { tools: ["./tool.mjs"] } : {}) },
    ...(includeTool ? { permissions: { filesystem: ["read"] } } : approved ? { permissions: { desktop: ["session.readSummary", "session.readContent"] } } : {}) }));
  if (includeTool) await writeFile(join(sourcePath, "tool.mjs"), "throw new Error('offline desktop must never import this tool')");
  await writeFile(join(sourcePath, "desktop.json"), JSON.stringify({ schemaVersion: 1, settings: fields, slots: {
    "shell.floating": [{ id: "clock", title: "Clock", html: "./clock.html", ...(approved ? { followSession: true, capabilities: ["session.readSummary", "session.readContent"] } : {}) }],
    "main.page": [{ id: "workbench", title: "Studio", html: "./clock.html", navigation: { position: "sidebar", icon: "layout-dashboard" } }],
  } }));
  await writeFile(join(sourcePath, "clock.html"), html);
  await service.installLocal!({ cwd: root, sourcePath, scope: "user", approvedPermissions: approved ?? (includeTool ? ["desktop:render", "filesystem:read"] : ["desktop:render"]) });
  const catalog = await service.desktopCatalog!();
  expect(catalog.diagnostics).toEqual([]);
  const installed = catalog.contributions.filter(item => item.pluginId === pluginId);
  expect(installed.map(entry => entry.placement)).toEqual(["shell.floating", "main.page"]);
  expect(JSON.stringify(catalog)).not.toContain("clock.html");
  return installed[0]!;
}
function read(entry: DesktopContributionEntry) {
  return service.desktopResource!({ pluginId: entry.pluginId, scope: entry.scope, resourceId: entry.html!.resourceId, expectedPackageDigest: entry.packageDigest });
}

it("requires approval before a package update can deliver native renderer code", async () => {
  await install();
  const sourcePath = join(root, id);
  const input = { cwd: root, sourcePath, scope: "user" as const };
  await writeFile(join(sourcePath, ".vykor-plugin/plugin.json"), JSON.stringify({
    schemaVersion: 1, id, name: "desktop", version: "2",
    components: { desktop: "./desktop.json" }, permissions: { desktop: ["nativeComponent", "composer.insert"] },
  }));
  await writeFile(join(sourcePath, "desktop.json"), JSON.stringify({ schemaVersion: 1, slots: {
    "composer.toolbar.right": [{ id: "timer", title: "Timer", component: "./timer.js" }],
  } }));
  const code = "export default function Timer() { return 'Timer' }";
  await writeFile(join(sourcePath, "timer.js"), code);
  await expect(service.installLocal!({ ...input, approvedPermissions: ["desktop:render"] }))
    .rejects.toThrow("missing=[desktop:nativeComponent]");
  await service.installLocal!({ ...input, approvedPermissions: ["desktop:render", "desktop:nativeComponent"] });
  const [entry] = (await service.desktopCatalog!()).contributions;
  expect(entry).toMatchObject({ approvedCapabilities: ["desktop:render", "desktop:nativeComponent"] });
  const request = { pluginId: id, scope: entry!.scope, resourceId: "timer:component", expectedPackageDigest: entry!.packageDigest };
  await expect(service.desktopResource!(request)).resolves.toMatchObject({
    mimeType: "text/javascript", bytesBase64: Buffer.from(code).toString("base64"),
  });
  await updateInstalledPluginStore(getInstalledPluginStorePath(), store => {
    store.plugins[`user::${id}`]!.approvedPermissions = ["desktop:render"];
  });
  expect((await service.desktopCatalog!()).contributions).toEqual([]);
  await expect(service.desktopResource!(request)).rejects.toThrow("desktop_resource_unavailable");
});

it("discovers and reads workbenches with the same local ID from two installed plugins", async () => {
  await install();
  await install("1", false, undefined, "test.second-studio");
  const catalog = await service.desktopCatalog!();
  const pages = catalog.contributions.filter(entry => entry.placement === "main.page");
  expect(catalog.settingsByPlugin).toEqual({ [id]: fields, "test.second-studio": fields });
  for (const entry of catalog.contributions) expect(entry).not.toHaveProperty("settings");
  expect(pages.map(entry => entry.pluginId).sort()).toEqual([id, "test.second-studio"].sort());
  for (const page of pages) {
    expect(page).toMatchObject({ id: "workbench", navigation: { position: "sidebar", icon: "layout-dashboard" } });
    await expect(read(page)).resolves.toMatchObject({ bytesBase64: html.toString("base64") });
  }
});

it("verifies exact bytes and rejects identical HTML from a replaced package", async () => {
  const old = await install();
  expect(await read(old)).toEqual({ ...old.html, bytesBase64: html.toString("base64"),
    mimeType: "text/html", sha256: createHash("sha256").update(html).digest("hex") });
  const next = await install("2");
  expect(next.html).toEqual(old.html);
  expect(next.packageDigest).not.toEqual(old.packageDigest);
  await expect(read(old)).rejects.toThrow();
  await expect(read(next)).resolves.toMatchObject({bytesBase64: html.toString("base64")});
});

it("invalidates reads after disabling, re-enabling, revoking and uninstalling", async () => {
  const entry = await install();
  await service.setEnabled({ id, cwd: root, enabled: false });
  const disabled = await service.desktopCatalog!();
  expect(disabled.contributions).toEqual([]);
  expect(disabled.settingsByPlugin).toEqual({});
  await expect(read(entry)).rejects.toThrow();
  await service.setEnabled({ id, cwd: root, enabled: true });
  await expect(read(entry)).resolves.toBeDefined();
  await updateInstalledPluginStore(getInstalledPluginStorePath(), store => { store.plugins[`user::${id}`]!.approvedPermissions = []; });
  await expect(read(entry)).rejects.toThrow();
  const revoked = await service.desktopCatalog!();
  expect(revoked.contributions).toEqual([]);
  expect(revoked.settingsByPlugin).toEqual({});
  await service.uninstall!({ id, cwd: root });
  await expect(read(entry)).rejects.toThrow();
  expect(revisionChanges).toEqual([1, 2, 3, 4, 5]);
});

it("selects one approved managed winner and checks even a persisted managed digest", async () => {
  const user = await install();
  await updateInstalledPluginStore(getInstalledPluginStorePath(), store => {
    store.plugins[`managed::${id}`] = { ...store.plugins[`user::${id}`]!, scope: "managed" };
  });
  const [winner] = (await service.desktopCatalog!()).contributions;
  expect(winner!.scope).toBe("managed");
  const { plugins } = await service.list({ cwd: root });
  expect(plugins.find((p) => p.scope === "user")).toMatchObject({ activation: "inactive", runtimeStatus: { code: "desktop_shadowed" } });
  expect(plugins.find((p) => p.scope === "managed")).toMatchObject({ activation: "active", runtimeStatus: { state: "loaded" } });
  await expect(read(user)).rejects.toThrow();
  await expect(read(winner!)).resolves.toBeDefined();
  await updateInstalledPluginStore(getInstalledPluginStorePath(), store => { store.plugins[`managed::${id}`]!.behaviorDigest = "0".repeat(64); });
  await expect(read(winner!)).rejects.toThrow();
});

it("keeps approved offline rendering independent from a revoked tool permission", async () => {
  const entry = await install("1", true);
  await updateInstalledPluginStore(getInstalledPluginStorePath(), store => { store.plugins[`user::${id}`]!.approvedPermissions = ["desktop:render"]; });
  expect((await service.desktopCatalog!()).contributions[0]?.approvedCapabilities).toEqual(["desktop:render"]);
  await expect(read(entry)).resolves.toBeDefined();
  const store = await readInstalledPluginStore(getInstalledPluginStorePath());
  await writeFile(join(store.plugins[`user::${id}`]!.cachePath, "tool.mjs"), "updated");
  await expect(read(entry)).rejects.toThrow();
});

it("keeps app rendering independent from desktop settings approval", async () => {
  const sourcePath = join(root, id);
  await mkdir(join(sourcePath, ".vykor-plugin"), { recursive: true });
  await writeFile(join(sourcePath, ".vykor-plugin/plugin.json"), JSON.stringify({
    schemaVersion: 1, id, name: "desktop", version: "1", components: { desktop: "./desktop.json" },
  }));
  await writeFile(join(sourcePath, "desktop.json"), JSON.stringify({ schemaVersion: 1, settings: fields, slots: {
    "conversation.view": [{ id: "app", title: "App", html: "./app.html", mcpApp: { tools: [] } }],
  } }));
  await writeFile(join(sourcePath, "app.html"), html);
  await service.installLocal!({ cwd: root, sourcePath, scope: "user",
    approvedPermissions: ["desktop:render", "ui:render", "ui:invoke-own-tools"] });
  expect((await service.desktopCatalog!()).settingsByPlugin).toEqual({ [id]: fields });
  await updateInstalledPluginStore(getInstalledPluginStorePath(), store => {
    store.plugins[`user::${id}`]!.approvedPermissions = ["ui:render", "ui:invoke-own-tools"];
  });
  const catalog = await service.desktopCatalog!();
  expect(catalog.contributions).toMatchObject([{ id: "app", mcpApp: true, approvedCapabilities: ["ui:render"] }]);
  expect(catalog.settingsByPlugin).toEqual({});
});

it.each(["change", "remove"])("rejects resource files that %s after discovery", async mutation => {
  const entry = await install();
  const { plugins } = await readInstalledPluginStore(getInstalledPluginStorePath());
  const path = join(plugins[`user::${id}`]!.cachePath, "clock.html");
  if (mutation === "remove") await unlink(path); else await writeFile(path, "alternate bytes");
  await expect(read(entry)).rejects.toThrow();
  expect((await service.desktopCatalog!()).contributions).toHaveLength(0);
});

it.each(["enabled", "uiEnabled"] as const)("applies the daemon-wide %s switch to catalog and delivery", async key => {
  const entry = await install();
  settings.current.plugins[key] = false;
  expect((await service.desktopCatalog!()).contributions).toEqual([]);
  await expect(read(entry)).rejects.toThrow();
});

it.each(["disable", "change another package file"])("discards bytes if we %s during delivery", async mutation => {
  const entry = await install();
  const original = installedPlugins.readDesktopContributionBytes;
  const held = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  const spy = vi.spyOn(installedPlugins, "readDesktopContributionBytes").mockImplementationOnce(async (...args) => {
    const bytes = await original(...args);
    held.resolve();
    await delivered.promise;
    return bytes;
  });
  try {
    const pending = read(entry);
    await held.promise;
    if (mutation === "disable") {
      await service.setEnabled({ id, cwd: root, enabled: false });
    } else {
      const store = await readInstalledPluginStore(getInstalledPluginStorePath());
      await writeFile(join(store.plugins[`user::${id}`]!.cachePath, "other.txt"), "updated content");
    }
    delivered.resolve();
    await expect(pending).rejects.toThrow(mutation === "disable" ? "desktop_catalog_changed" : "desktop_package_changed");
  } finally {
    delivered.resolve();
    spy.mockRestore();
  }
});

it("keeps HTML available under partial approvals and reflects reduced permissions on reinstall", async () => {
  await install("1", false, ["desktop:render", "desktop:session.readContent", "desktop:session.readSummary"]);
  const entry = await install("1", false, ["desktop:render", "desktop:session.readSummary"]);
  expect(entry).toMatchObject({ requiredCapabilities: ["desktop:render", "desktop:session.readSummary", "desktop:session.readContent"],
    approvedCapabilities: ["desktop:render", "desktop:session.readSummary"] });
  expect((await read(entry)).bytesBase64).toBe(html.toString("base64"));
  expect((await service.list({ cwd: root })).plugins[0]?.installation).toBe("installed");
});
