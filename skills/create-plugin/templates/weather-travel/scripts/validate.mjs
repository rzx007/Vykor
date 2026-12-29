import { readFile, lstat } from "node:fs/promises";
import { resolve, dirname, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { warnLocalServices } from "./local-services.mjs";
import { definitions } from "../src/tools.mjs";
import { resourceUri } from "../src/identity.mjs";

export async function validate(root = resolve(dirname(fileURLToPath(import.meta.url)), "..")) {
  const read = async file => JSON.parse(await readFile(resolve(root, file), "utf8"));
  const config = await read("plugin.config.json");
  const manifest = await read(".vykor-plugin/plugin.json");
  const pkg = await read("package.json");
  const lock = await read("package-lock.json");
  if (manifest.id !== config.id || manifest.name !== config.displayName || manifest.version !== config.version || pkg.version !== config.version || lock.version !== config.version || lock.packages[""].version !== config.version)
    throw new Error("Identity or package version mismatch");
  if (manifest.schemaVersion !== 3 || manifest.icon !== "./icon.png" || !manifest.prompts?.length || manifest.components?.desktop || manifest.permissions?.desktop)
    throw new Error("Missing manifest presentation");
  async function local(file) {
    if (!file.startsWith("./") || file.includes("\\") || file.split("/").includes("..")) throw new Error("Invalid component path");
    const path = resolve(root, file), rel = relative(root, path);
    if (isAbsolute(rel) || rel.startsWith("..")) throw new Error("Escaping component path");
    for (const part of rel.split(/[\\/]/).reduce((paths, part) => [...paths, resolve(paths.at(-1) ?? root, part)], []))
      if ((await lstat(part)).isSymbolicLink()) throw new Error("Linked component path");
    if (!(await lstat(path)).isFile()) throw new Error("Missing component file");
  }
  for (const component of Object.values(manifest.components)) {
    for (const entry of Array.isArray(component) ? component : [component]) await local(typeof entry === "string" ? entry : entry.entry);
  }
  await local(manifest.icon);
  warnLocalServices(manifest, manifest.id);
  const page = manifest.views?.[config.name];
  if (!page || !["conversation.view", "tools.panel"].includes(page.slot) || !page.mcpApp || page.permissions?.includes("render")) throw new Error("Missing weather page");
  const app = page.mcpApp;
  const policies = config.backend === "native" ? app.tools.filter(tool => tool.authorization) : app.toolPolicies;
  for (const policy of policies) {
    const tool = definitions.find(tool => `${config.toolPrefix}${tool.key}` === policy.tool);
    if (!tool || tool.visibility.length !== 1 || tool.visibility[0] !== "app" || policy.authorization !== "plugin-data-write") throw new Error("Unsafe autosave tool policy");
  }
  if (policies.length !== 2 || manifest.permissions.pluginData?.[0] !== "write") throw new Error("Missing finite save authorization");
  if (config.backend === "native") {
    if (manifest.components.tools.length !== 3 || manifest.components.mcpServers) throw new Error("Mixed backends");
    if (page.entry !== "./dist/ui/panel.html" || app.server || app.tools.length !== definitions.length) throw new Error("Missing Native App resource or tool bindings");
    for (const definition of definitions) {
      const binding = app.tools.find(tool => `${config.toolPrefix}${definition.key}` === tool.tool);
      if (JSON.stringify(binding?.visibility) !== JSON.stringify(definition.visibility) || Boolean(binding?.showResult) !== definition.visibility.includes("model")) throw new Error("Invalid Native App tool binding");
    }
  } else {
    if (manifest.components.tools || manifest.components.mcpServers.length !== 1) throw new Error("Mixed backends");
    const mcp = await read("mcp.json");
    const serverName = "p" + createHash("sha256").update(config.id).digest("hex").slice(0, 8);
    if (page.entry || app.resourceUri !== resourceUri || app.server !== serverName || Object.keys(mcp.servers).length !== 1 || mcp.servers[app.server]?.cwd !== "${VYKOR_PLUGIN_ROOT}") throw new Error("Missing unique host binding");
    await local("./dist/server.mjs");
  }
  await local("./dist/ui/panel.html");
  const html = await readFile(resolve(root, "dist/ui/panel.html"), "utf8");
  if (Buffer.byteLength(html) > 16 * 1024 * 1024 || /<(?:script|link|iframe)\b[^>]*(?:src|href)\s*=/i.test(html)) throw new Error("App is not offline");
  return manifest;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await validate();
  console.log("Standalone package checks passed; use vykor plugin validate for host admission validation.");
}
