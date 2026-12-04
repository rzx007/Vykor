import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { validateNativePlugin } from "../../manifest/validate.js";
import { loadNativePlugin } from "../../loading/load-native-plugin.js";
import { DESKTOP_COMPOSER_PLACEMENTS, type DesktopPermission } from "@vykor/plugin-contracts/desktop";
import { requestedPluginPermissions } from "../../installation/installer.js";
import { nativeAppDefinition, writeNativeAppFixture } from "../../__test__/helpers/native-app.js";
import { readDesktopContributionBytes } from "../desktop.js";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "vykor-desktop-files-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a1sAAAAASUVORK5CYII=", "base64");
const slots = {
  "start.visual": [{ id: "avatar", title: "Avatar", image: "./ui/pixel.png", cover: "./ui/pixel.png" }],
  "shell.floating": [{ id: "timer", title: "Timer", html: "./ui/panel.html", capabilities: ["render"] }],
  "appearance.theme": [{ id: "warm", title: "Warm", colors: { light: { background: "#f6f0e7" } }, uiFont: "inter", codeFont: "consolas" }],
  "shell.brand": [{ id: "studio", title: "Studio", name: "Studio", image: "./ui/pixel.png" }],
};
async function fixture(value: unknown = { schemaVersion: 1, slots }, mixed = false, capabilities: DesktopPermission[] = ["render"]) {
  const plugin = await writeNativeAppFixture(root);
  if (!mixed) plugin.manifest.components = {};
  plugin.manifest.components.desktop = "./ui/desktop.json";
  plugin.manifest.permissions = { desktop: capabilities };
  await writeFile(join(root, "ui/pixel.png"), png);
  await writeFile(join(root, "ui/desktop.json"), JSON.stringify(value));
  await writeFile(plugin.manifestPath, JSON.stringify(plugin.manifest));
  return validateNativePlugin(root);
}
it("loads pure desktop resources and hashes exact binary and UTF-8 bytes", async () => {
  const { plugin, status } = await fixture();
  expect(status).toBe("valid");
  expect(requestedPluginPermissions(plugin!.manifest)).toEqual(["desktop:render"]);
  const desktop = (await loadNativePlugin(plugin!)).components.desktop!.value!;
  expect(desktop.contributions.map(c => c.id)).toEqual(["avatar", "timer", "warm", "studio"]);
  expect(desktop.contributions[2]).toMatchObject({ colors: { light: { background: "#F6F0E7" } }, codeFont: "consolas" });
  const image = desktop.resources.get("avatar:image")!;
  expect(await readDesktopContributionBytes(root, image)).toEqual(png);
  await writeFile(join(root, "ui/pixel.png"), Buffer.concat([png, Buffer.from([1])]));
  await expect(readDesktopContributionBytes(root, image)).rejects.toThrow("desktop_resource_changed");
});
it("loads ordinary slots alongside native and MCP application surfaces", async () => {
  const source = await writeNativeAppFixture(root);
  source.manifest.components = { desktop: "./ui/desktop.json", tools: ["./tools/index.mjs"], mcpServers: ["./mcp.json"] };
  await writeFile(source.manifestPath, JSON.stringify(source.manifest));
  await writeFile(join(root, "mcp.json"), JSON.stringify({ servers: { notes: { type: "stdio", command: "node" } } }));
  await writeFile(join(root, "ui/desktop.json"), JSON.stringify({ schemaVersion: 1, slots: {
    "conversation.view": [
      { id: "plain", title: "Plain", html: "./ui/panel.html" },
      { id: "native", title: "Native", html: "./ui/panel.html", mcpApp: { tools: [{ tool: "SaveDocument", visibility: ["model"], showResult: true }] } },
    ],
    "tools.panel": [{ id: "remote", title: "Remote", mcpApp: { server: "notes", resourceUri: "ui://notes/editor.html" } }],
  } }));
  const validated = await validateNativePlugin(root);
  expect(validated.status).toBe("valid");
  const loaded = await loadNativePlugin(validated.plugin!);
  expect(loaded.components.desktop?.value?.contributions).toEqual([
    expect.objectContaining({ id: "plain", html: expect.anything() }),
    expect.objectContaining({ id: "native", mcpApp: true }),
    expect.objectContaining({ id: "remote", mcpApp: true }),
  ]);
  expect([...loaded.components.desktop!.value!.resources.keys()]).toEqual(["plain:html"]);
  expect(loaded.components.apps?.value?.flatMap(app => app.definition.surfaces)).toEqual([
    expect.objectContaining({ id: "native", backend: "native", placement: "conversation.view" }),
    expect.objectContaining({ id: "remote", backend: "remote", placement: "tools.panel", resourceUri: "ui://notes/editor.html" }),
  ]);
  expect(requestedPluginPermissions(validated.plugin!.manifest, validated.plugin!.desktop)).toEqual([
    "desktop:render", "ui:invoke-own-tools", "ui:render",
  ]);
});
it.each([
  { id: "bad", title: "Bad", image: "./ui/pixel.png", html: "./ui/panel.html" },
  { id: "bad", title: "Bad" }, { id: "bad", title: "Bad", image: "./ui/missing.png" },
  { id: "bad", title: "Bad", html: "./../outside.html" },
])("keeps working Apps when desktop declaration fails", async invalid => {
  const { plugin } = await fixture({ schemaVersion: 1, slots: { ...nativeAppDefinition().slots, "start.visual": [invalid], "unknown.slot": [{ id: "later" }] } }, true);
  const loaded = await loadNativePlugin(plugin!);
  expect(loaded.components.apps?.status).toBe("loaded");
  expect(loaded.components.desktop?.value?.contributions).toEqual([expect.objectContaining({ id: "editor", mcpApp: true })]);
  expect(loaded.diagnostics.map(issue => issue.code)).toContain("desktop_slot_unknown");
});

it("validates each workbench's resource, sidebar position, icon and window capabilities", async () => {
  const navigation = { position: "sidebar", icon: "layout-dashboard" };
  const base = { title: "Workbench", html: "./ui/panel.html", navigation };
  const result = await fixture({ schemaVersion: 1, slots: { "main.page": [
    { ...base, id: "studio" }, { ...base, id: "duplicate" }, { ...base, id: "duplicate" },
    { id: "missing-html", title: base.title, navigation },
    { ...base, id: "missing-file", html: "./missing.html" },
    { ...base, id: "escape", html: "./../outside.html" },
    { ...base, id: "position", navigation: { ...navigation, position: "header" } },
    { ...base, id: "icon", navigation: { ...navigation, icon: "missing-icon" } },
    { ...base, id: "session", capabilities: ["session.readContent"] },
  ] } }, false, ["session.readContent"]);
  const desktop = result.plugin!.desktop!;
  expect(desktop.contributions).toEqual([expect.objectContaining({
    id: "studio", placement: "main.page", navigation, requiredCapabilities: ["desktop:render"],
    html: expect.objectContaining({ resourceId: "studio:html", mimeType: "text/html" }),
  })]);
  expect(desktop.diagnostics.map(({ placement, id, code }) => [placement, id, code])).toEqual([
    ["main.page", "duplicate", "desktop_id_duplicate"], ["main.page", "duplicate", "desktop_id_duplicate"],
    ["main.page", "missing-html", "desktop_entry_invalid"], ["main.page", "missing-file", "desktop_resource_invalid"],
    ["main.page", "escape", "desktop_resource_invalid"], ["main.page", "position", "desktop_entry_invalid"],
    ["main.page", "icon", "desktop_entry_invalid"], ["main.page", "session", "desktop_entry_invalid"],
  ]);
});
it("rejects a session capability on settings pages even when the plugin has declared it", async () => {
  const page = { title: "Settings", html: "./ui/panel.html" };
  const { plugin } = await fixture({ schemaVersion: 1, slots: {
    "settings.extension": [
      { ...page, id: "preferences", capabilities: ["render"] },
      { ...page, id: "session-settings", capabilities: ["session.readContent"] },
    ],
  } }, false, ["render", "session.readContent"]);
  const desktop = (await loadNativePlugin(plugin!)).components.desktop!.value!;
  expect(desktop.contributions.map(entry => entry.id)).toEqual(["preferences"]);
  expect(desktop.diagnostics).toEqual([
    expect.objectContaining({ placement: "settings.extension", id: "session-settings", code: "desktop_entry_invalid" }),
  ]);
});
it("rejects a linked image directory inside the plugin", async () => {
  await mkdir(join(root, "pictures"));
  await symlink(join(root, "pictures"), join(root, "link"), "junction");
  await writeFile(join(root, "pictures/pixel.png"), png);
  const result = await fixture({ schemaVersion: 1, slots: { "start.visual": [{ id: "bad", title: "Bad", image: "./link/pixel.png" }] } });
  expect(result.status).toBe("invalid");
});
it("accepts a one-frame GIF cover and reserves animated GIFs for the start image", async () => {
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
  const frame = gif.subarray(gif.indexOf(0x2c, 13), -1);
  await mkdir(join(root, "ui"));
  await writeFile(join(root, "ui/cover.gif"), gif);
  await writeFile(join(root, "ui/run.gif"), Buffer.concat([gif.subarray(0, -1), frame, Buffer.from([0x3b])]));
  const result = await fixture({ schemaVersion: 1, slots: {
    "start.visual": [
      { id: "run", title: "Run", image: "./ui/run.gif", cover: "./ui/cover.gif" },
      { id: "bad-cover", title: "Animated cover", image: "./ui/cover.gif", cover: "./ui/run.gif" },
    ],
    "shell.brand": [{ id: "brand-gif", title: "GIF logo", image: "./ui/cover.gif" }],
  } });
  expect(result.plugin!.desktop!.contributions.map(entry => entry.id)).toEqual(["run"]);
  expect(result.plugin!.desktop!.diagnostics.map(issue => issue.id)).toEqual(["bad-cover", "brand-gif"]);
});
it.each([{ colors: { light: { accent: "#123456" } } }, { uiFont: "url(font)" }, { codeFont: "unknown" },
  { colors: { dark: { background: "url(x)" } } }])("rejects unknown theme values", async theme => {
  expect((await fixture({ schemaVersion: 1, slots: { "appearance.theme": [{ id: "theme", title: "Theme", ...theme }] } })).status).toBe("invalid");
});

it("loads independent session views, restricts action targets and keeps settings in window scope", async () => {
  const html = "./ui/panel.html";
  const settings = [{ id: "dense", type: "boolean", title: "紧凑", default: true }];
  const checked = await fixture({ schemaVersion: 1, settings, slots: {
    "conversation.header.actions": [{ id: "launch", title: "记录", icon: "book", targetId: "records" }],
    "composer.above": [{ id: "bad-launch", title: "坏入口", icon: "book", targetId: "config" }],
    "tools.panel": [{ id: "panel", title: "面板", html, capabilities: ["session.readSummary"] }],
    "conversation.view": [{ id: "records", title: "记录", html, capabilities: ["session.readContent", "navigation.revealMessage"] }],
    "shell.floating": [{ id: "unbound", title: "无会话浮窗", html, capabilities: ["session.readSummary"] }],
    "settings.extension": [{ id: "config", title: "设置", html }],
  } }, false, ["session.readSummary", "session.readContent", "navigation.revealMessage"]);
  const desktop = checked.plugin!.desktop!;
  expect(desktop.contributions.map(entry => entry.id)).toEqual(["launch", "panel", "records", "config"]);
  expect(desktop.settings).toEqual(settings);
  for (const entry of desktop.contributions) expect(entry).not.toHaveProperty("settings");
  expect(desktop.contributions.find(entry => entry.id === "records")).toMatchObject({
    requiredCapabilities: ["desktop:render", "desktop:session.readContent", "desktop:navigation.revealMessage"],
  });
  expect(desktop.diagnostics.map(issue => issue.id).sort()).toEqual(["bad-launch", "unbound"]);
});

it.each(DESKTOP_COMPOSER_PLACEMENTS)("allows a view button or a native component in %s", async placement => {
  const js = Buffer.from("export default function Timer() { return '◷' }");
  await writeFile(join(root, "timer.js"), js);
  const component = { id: "timer", title: "Timer", component: "./timer.js" };
  const action = { id: "open", title: "Records", targetId: "records", icon: "list" };
  const manifest = { schemaVersion: 1, slots: {
    "tools.panel": [{ id: "records", title: "Records", html: "./ui/panel.html" }],
    [placement]: [action, component, { ...component, ...action, id: "mixed" },
      { ...component, id: "wrong-type", component: "./ui/panel.html" }],
  } };
  const unauthorized = await fixture(manifest);
  expect(unauthorized.plugin!.desktop!.contributions.map(entry => entry.id)).toEqual(["records", "open"]);
  const checked = await fixture(manifest, false, ["nativeComponent", "composer.insert"]);
  const desktop = checked.plugin!.desktop!;
  expect(desktop.diagnostics.map(issue => issue.id)).toEqual(["mixed", "wrong-type"]);
  expect(desktop.contributions[2]).toMatchObject({ id: "timer", requiredCapabilities: [
    "desktop:render", "desktop:nativeComponent", "desktop:composer.insert",
  ], component: { resourceId: "timer:component", mimeType: "text/javascript" } });
  const resource = desktop.resources.get("timer:component")!;
  expect(await readDesktopContributionBytes(root, resource)).toEqual(js);
  await writeFile(join(root, "timer.js"), "export default null");
  await expect(readDesktopContributionBytes(root, resource)).rejects.toThrow("desktop_resource_changed");
});
