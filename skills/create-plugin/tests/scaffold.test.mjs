import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, access, rm, cp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createPlugin } from "../scripts/create-plugin.mjs";

const work = await mkdtemp(join(tmpdir(), "weather-starter-scaffold-"));
after(() => rm(work, { recursive: true, force: true }));
test("generates distinct standalone native and MCP projects with one backend", async () => {
  for (const backend of ["native", "mcp"]) {
    const root = join(work, backend);
    const result = await createPlugin({ dir: root, id: `example.${backend}-weather`, name: `${backend}-weather`, backend });
    const config = JSON.parse(await readFile(join(root, "plugin.config.json"), "utf8"));
    const manifest = JSON.parse(await readFile(join(root, ".vykor-plugin/plugin.json"), "utf8"));
    assert.equal(config.backend, backend);
    assert.equal(manifest.schemaVersion, 3);
    assert.equal(manifest.id, `example.${backend}-weather`);
    assert.equal(manifest.name, config.displayName);
    assert.equal(manifest.version, "1.0.0");
    assert.equal(manifest.icon, "./icon.png");
    assert.equal(manifest.components.tools?.length ?? 0, backend === "native" ? 3 : 0);
    assert.equal(manifest.components.mcpServers?.length ?? 0, backend === "mcp" ? 1 : 0);
    assert.equal(manifest.components.apps, undefined);
    assert.equal(manifest.components.desktop, undefined);
    assert.equal(manifest.permissions.desktop, undefined);
    assert.deepEqual(Object.keys(manifest.views), [`${backend}-weather`]);
    const page = manifest.views[`${backend}-weather`];
    assert.equal(page.slot, "tools.panel");
    assert.equal(page.title, config.displayName);
    if (backend === "native") {
      assert.equal(page.entry, "./dist/ui/panel.html");
      assert.deepEqual(page.mcpApp.tools.find(tool => tool.tool.endsWith("GetForecast")), {
        tool: `${config.toolPrefix}GetForecast`, visibility: ["model", "app"], showResult: true,
      });
      assert.deepEqual(page.mcpApp.tools.find(tool => tool.tool.endsWith("SavePlanDraft")), {
        tool: `${config.toolPrefix}SavePlanDraft`, visibility: ["app"], authorization: "plugin-data-write",
      });
    } else {
      assert.equal(page.entry, undefined);
      assert.equal(page.mcpApp.resourceUri, "ui://mcp-weather/panel");
    }
    await assert.rejects(access(join(root, "ui/desktop.json")));
    await access(join(root, "icon.png"));
    await assert.rejects(access(join(root, "ui/apps.json")));
    await access(join(root, "adapters", backend));
    await assert.rejects(access(join(root, "adapters", backend === "native" ? "mcp" : "native")));
    assert.equal(result.root, root);
    const { createPluginAppClient } = await import(pathToFileURL(join(root, 'ui/app-client.mjs')).href);
    const { createWeatherTools } = await import(pathToFileURL(join(root, 'src/app-tools.mjs')).href);
    const { names } = await import(pathToFileURL(join(root, 'src/identity.mjs')).href);
    const requests = [];
    const response = { content: [], structuredContent: { kind: 'places', places: [] } };
    const client = createPluginAppClient({ async callServerTool(request) { requests.push(request); return response; } });
    assert.equal(await client.call(createWeatherTools(names).SearchPlaces, { query: 'Shanghai' }), response);
    assert.deepEqual(requests, [{ name: `${config.toolPrefix}SearchPlaces`, arguments: { query: 'Shanghai' } }]);
    await access(join(root, 'ui/app-client.d.mts'));
    await assert.rejects(createPlugin({ dir: root, id: manifest.id, name: config.name, backend }), /exist|存在/i);
  }
  const native = JSON.parse(await readFile(join(work, "native/plugin.config.json"), "utf8"));
  const mcp = JSON.parse(await readFile(join(work, "mcp/plugin.config.json"), "utf8"));
  assert.notEqual(native.toolPrefix, mcp.toolPrefix);
});
test("MCP service names are unique per identity and generated tool names fit provider limits", async () => {
  const servers = [];
  for (let index = 0; index < 2; index++) {
    const root = join(work, `unique-${index}`);
    const { config } = await createPlugin({ dir: root, id: `example.long-${index}`, name: "weather-" + "x".repeat(50), backend: "mcp" });
    const mcp = JSON.parse(await readFile(join(root, "mcp.json"), "utf8"));
    const manifest = JSON.parse(await readFile(join(root, ".vykor-plugin/plugin.json"), "utf8"));
    const { server } = manifest.views[config.name].mcpApp;
    servers.push(server);
    assert.equal(Object.keys(mcp.servers)[0], server);
    assert.ok((config.toolPrefix + "ApplyPlanOperations").length <= 64);
    assert.ok((`mcp__${server}__${config.toolPrefix}ApplyPlanOperations`).length <= 64);
  }
  assert.notEqual(servers[0], servers[1]);
});
test("reconfiguring generated files preserves the author's selected view slot", async () => {
  const root = join(work, "custom-slot");
  const { config } = await createPlugin({ dir: root, id: "example.custom-slot", name: "custom-slot" });
  const manifestPath = join(root, ".vykor-plugin/plugin.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.views[config.name].slot = "conversation.view";
  manifest.views[config.name].title = "外出行程";
  manifest.settings = [{ id: "temperature-unit", type: "enum", title: "温度单位", default: "c", options: ["c", "f"] }];
  await writeFile(manifestPath, JSON.stringify(manifest));
  const { configure } = await import(pathToFileURL(join(root, "scripts/configure.mjs")).href);
  await configure(root);
  const updated = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.equal(updated.views[config.name].slot, "conversation.view");
  assert.equal(updated.views[config.name].title, "外出行程");
  assert.deepEqual(updated.settings, manifest.settings);
});
test("weather MCP Apps accept only conversation views and tool panels", async () => {
  const root = join(work, "weather-supported-slots");
  const { config } = await createPlugin({ dir: root, id: "example.weather-slots", name: "weather-slots" });
  await mkdir(join(root, "dist/native"), { recursive: true });
  await mkdir(join(root, "dist/ui"), { recursive: true });
  for (const file of ["network.mjs", "data.mjs", "export.mjs"]) await writeFile(join(root, "dist/native", file), "");
  await writeFile(join(root, "dist/ui/panel.html"), "<html></html>");
  const manifestPath = join(root, ".vykor-plugin/plugin.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const { validate } = await import(pathToFileURL(join(root, "scripts/validate.mjs")).href);
  manifest.views[config.name].slot = "main.page";
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(validate(root), /Missing weather page/);
  for (const slot of ["conversation.view", "tools.panel"]) {
    manifest.views[config.name].slot = slot;
    await writeFile(manifestPath, JSON.stringify(manifest));
    await validate(root);
  }
});
test("rejects unsafe or invalid identities before creating files", async () => {
  for (const change of [{ id: "../escape" }, { name: "bad name" }, { backend: "unknown" }, { version: "1.0.0-beta" }]) {
    const root = join(work, `invalid-${Object.keys(change)[0]}`);
    await assert.rejects(createPlugin({ dir: root, id: "example.weather", name: "weather", backend: "native", ...change }));
    await assert.rejects(access(root));
  }
});

test("a separately installed Skill works beneath a parent named dist", async () => {
  const distribution = fileURLToPath(new URL("../", import.meta.url));
  const installed = join(work, 'dist', 'create-plugin');
  await mkdir(installed, { recursive: true });
  await cp(distribution, installed, { recursive: true, filter: source => !relative(distribution, source).split(/[\\/]/).some(part => ['node_modules', 'dist', '.git'].includes(part)) });
  const { createPlugin: createInstalledPlugin } = await import(pathToFileURL(join(installed, 'scripts/create-plugin.mjs')).href);
  const root = join(work, 'from-installed-skill');
  await createInstalledPlugin({ dir: root, id: 'example.portable', name: 'portable', backend: 'native' });
  await access(join(root, 'src/service.mjs'));
  await access(join(root, 'package.json'));
});

test("generated projects warn about loopback pages and APIs without disclosing private URL data", async () => {
  const dir = join(work, "local-services");
  await createPlugin({ dir, id: "example.local-services", name: "local-services" });
  const { localServiceOrigins, warnLocalServices } = await import(pathToFileURL(join(dir, "scripts/local-services.mjs")).href);
  const manifest = { views: {
    "local-page": { slot: "main.page", entry: "http://localhost:8083/work?token=hidden" },
    panel: { slot: "tools.panel", entry: "./panel.html", network: { allowedOrigins: ["http://localhost:8083", "http://[::1]:3000", "https://api.test"] } },
  } };
  assert.deepEqual(localServiceOrigins(manifest), ["http://[::1]:3000", "http://localhost:8083"]);
  const warnings = [];
  const warn = console.warn;
  try {
    console.warn = text => warnings.push(text);
    warnLocalServices(manifest, "example.local-services");
    warnLocalServices({ views: { remote: { slot: "main.page", entry: "https://localhost.example.com/" } } }, "example.remote");
  } finally { console.warn = warn; }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /localhost:8083/);
  assert.doesNotMatch(warnings[0], /token|hidden|api\.test/);
});

test("configuration refuses to convert old manifests and clears the native entry when switching to MCP", async () => {
  const root = join(work, "backend-switch");
  const { config } = await createPlugin({ dir: root, id: "example.backend-switch", name: "backend-switch" });
  const { configure } = await import(pathToFileURL(join(root, "scripts/configure.mjs")).href);
  await writeFile(join(root, "plugin.config.json"), JSON.stringify({ ...config, backend: "mcp" }));
  const manifest = await configure(root);
  assert.equal(manifest.views[config.name].entry, undefined);
  const file = join(root, ".vykor-plugin/plugin.json");
  const old = JSON.stringify({ ...manifest, schemaVersion: 2 });
  await writeFile(file, old);
  await assert.rejects(configure(root), /schemaVersion/);
  assert.equal(await readFile(file, "utf8"), old);
});
