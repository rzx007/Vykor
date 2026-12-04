import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PLUGIN_APP_DATA_LIMITS } from "@vykor/plugin-contracts/limits";
import { nativeAppDefinition, writeNativeAppFixture } from "../../__test__/helpers/native-app.js";
import { validateNativePlugin } from "../../manifest/validate.js";
import { loadNativePlugin } from "../../loading/load-native-plugin.js";
import { requestedPluginPermissions } from "../../installation/installer.js";
import { loadNativeAppMetadata } from "../apps.js";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "vykor-app-def-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const nativePage = nativeAppDefinition().slots["tools.panel"][0]!;
const notesPage = { id: "remote", title: "Remote", mcpApp: { server: "notes", resourceUri: "ui://notes/editor.html" } };

describe("plugin apps metadata", () => {
  it("requires declared plugin data permission and hashes the exact tool policy", async () => {
    const definition = nativeAppDefinition();
    const tool = definition.slots["tools.panel"][0]!.mcpApp.tools[0]!;
    tool.authorization = "plugin-data-write";
    tool.maxArgumentsBytes = 1024 * 1024;
    const plugin = await writeNativeAppFixture(root, definition);
    expect((await loadNativeAppMetadata(plugin)).status).toBe("invalid");
    plugin.manifest.permissions = { pluginData: ["write"] };
    const first = await loadNativeAppMetadata(plugin);
    expect(first.status).toBe("loaded");
    expect(first.value?.[0]?.definition.backends[0]?.toolPolicies).toEqual([
      { tool: "SaveDocument", authorization: "plugin-data-write", maxArgumentsBytes: 1024 * 1024 },
    ]);
    tool.maxArgumentsBytes = 2 * 1024 * 1024;
    await writeFile(join(root, "ui/desktop.json"), JSON.stringify(definition));
    expect((await loadNativeAppMetadata(plugin)).value![0]!.definitionDigest).not.toBe(first.value![0]!.definitionDigest);
  });

  it.each([
    { ...nativePage, mcpApp: { tools: [{ tool: "SaveDocument", visibility: ["app"], showResult: true }] } },
    { ...nativePage, mcpApp: { tools: [{ tool: "SaveDocument", visibility: ["app"], maxArgumentsBytes: PLUGIN_APP_DATA_LIMITS.maxArgsBytes + 1 }] } },
    { ...nativePage, mcpApp: { tools: [{ tool: "SaveDocument", visibility: ["app"], authorization: "filesystem-write" }] } },
    { ...nativePage, mcpApp: { tools: [{ tool: "SaveDocument", visibility: ["app"], inputSchema: {} }] } },
    { ...nativePage, mcpApp: { tools: [...nativePage.mcpApp.tools, ...nativePage.mcpApp.tools] } },
    { ...nativePage, html: "./ui/missing.html" },
    { ...notesPage, mcpApp: { ...notesPage.mcpApp, resourceUri: "https://notes.invalid/editor" } },
    notesPage,
  ])("rejects invalid app declarations (%j)", async page => {
    const plugin = await writeNativeAppFixture(root, { schemaVersion: 1, slots: { "tools.panel": [page] } });
    expect((await loadNativeAppMetadata(plugin)).status).toBe("invalid");
    expect((await validateNativePlugin(root)).status).toBe("invalid");
  });

  it.each([
    { "tools.panel": [{ ...nativePage, id: undefined }] },
    { "tools.panel": [nativePage, nativePage] },
    { "tools.panel": [{ ...nativePage, capabilities: ["render"] }] },
    { "settings.extension": [nativePage] },
    { "unknown.slot": [nativePage] },
    { "tools.panel": nativePage },
  ])("blocks malformed app entries before registering their tools (%j)", async slots => {
    await writeNativeAppFixture(root, { schemaVersion: 1, slots });
    expect((await validateNativePlugin(root)).diagnostics).toEqual([expect.objectContaining({
      severity: "error", code: "plugin_app_invalid_definition",
    })]);
  });

  it("loads immutable definitions and keeps the existing app-only permission approval", async () => {
    await writeNativeAppFixture(root);
    const validation = await validateNativePlugin(root);
    expect(validation.status).toBe("valid");
    const plugin = validation.plugin!;
    const loaded = await loadNativePlugin(plugin);
    expect(loaded.components.apps?.value).toHaveLength(1);
    expect(Object.isFrozen(loaded.components.apps?.value?.[0]?.definition.backends[0])).toBe(true);
    expect(Object.isFrozen(loaded.components.apps?.value?.[0]?.resources)).toBe(true);
    expect(requestedPluginPermissions(plugin.manifest, plugin.desktop)).toEqual(["ui:invoke-own-tools", "ui:render"]);
  });

  it("only permits one page to show results for a shared native tool", async () => {
    const mappedTool = { tool: "SaveDocument", visibility: ["model", "app"] };
    const primary = { ...nativePage, mcpApp: { tools: [{ ...mappedTool, showResult: true }] } };
    const sibling = { ...nativePage, id: "mirror", mcpApp: { tools: [mappedTool] } };
    const definition = { schemaVersion: 1, slots: { "tools.panel": [primary, sibling] } };
    const plugin = await writeNativeAppFixture(root, definition);
    expect((await loadNativeAppMetadata(plugin)).value?.flatMap(app => app.definition.backends)).toEqual([
      expect.objectContaining({ id: "editor", tools: [expect.objectContaining({ ui: { resourceUri: "ui://example.app-fixture/editor.html" } })] }),
      expect.objectContaining({ id: "mirror", tools: [mappedTool] }),
    ]);
    sibling.mcpApp.tools = [{ ...mappedTool, showResult: true } as typeof mappedTool];
    await writeFile(join(root, "ui/desktop.json"), JSON.stringify(definition));
    expect((await loadNativeAppMetadata(plugin)).status).toBe("invalid");
  });

  it("accepts the declaring plugin's MCP server and includes native resource bytes in the definition digest", async () => {
    const definition = { schemaVersion: 1, slots: { "tools.panel": [nativePage, notesPage] } };
    const plugin = await writeNativeAppFixture(root, definition);
    plugin.manifest.components.mcpServers = ["./mcp.json"];
    await writeFile(join(root, "mcp.json"), JSON.stringify({ servers: { notes: { type: "stdio", command: "node" } } }));
    const first = await loadNativeAppMetadata(plugin);
    expect(first.status).toBe("loaded");
    expect(first.value?.[1]?.definition.backends[0]).toEqual({ id: "remote", kind: "mcp-server", server: "notes" });
    await writeFile(join(root, "ui/desktop.json"), JSON.stringify(Object.fromEntries(Object.entries(definition).reverse())));
    expect((await loadNativeAppMetadata(plugin)).value![0]!.definitionDigest).toBe(first.value![0]!.definitionDigest);
    await writeFile(join(root, "ui/panel.html"), "changed");
    expect((await loadNativeAppMetadata(plugin)).value![0]!.definitionDigest).not.toBe(first.value![0]!.definitionDigest);
  });
});
