import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginAppNativeToolDeclaration } from "@vykor/plugin-contracts/manifest";
import type { ValidatedNativePlugin } from "../../shared/types.js";

export function nativeAppDefinition() {
  const tools: PluginAppNativeToolDeclaration[] = [{ tool: "SaveDocument", visibility: ["app"] }];
  return { schemaVersion: 1, slots: { "tools.panel": [{ id: "editor", title: "Editor", html: "./ui/panel.html", mcpApp: { tools } }] } };
}

export function fixtureViews(definition: unknown): ValidatedNativePlugin["manifest"]["views"] {
  const { slots } = definition as { slots: Record<string, Array<Record<string, unknown>>> };
  return Object.fromEntries(Object.entries(slots).flatMap(([slot, entries]) =>
    entries.map(({ id, html, capabilities, ...fields }) => {
      const permissions = Array.isArray(capabilities) ? capabilities.filter(cap => cap !== "render") : [];
      return [id, { slot, ...(html ? { entry: html } : {}), ...fields, ...(permissions.length ? { permissions } : {}) }];
    })));
}

export async function writeNativeAppFixture(root: string, definition: unknown = nativeAppDefinition()): Promise<ValidatedNativePlugin> {
  for (const dir of [".vykor-plugin", "ui", "tools"]) await mkdir(join(root, dir), { recursive: true });
  const plugin: ValidatedNativePlugin = { root, manifestPath: join(root, ".vykor-plugin/plugin.json"), manifest: {
    schemaVersion: 3, id: "example.app-fixture", name: "app-fixture", version: "1.0.0",
    views: fixtureViews(definition),
    components: { tools: ["./tools/index.mjs"] },
  } };
  await writeFile(plugin.manifestPath, JSON.stringify(plugin.manifest));

  await writeFile(join(root, "ui/panel.html"), "<!doctype html><p>App</p>");
  await writeFile(join(root, "tools/index.mjs"), "throw new Error('must not import during metadata load')");
  return plugin;
}
