import { type NodeRuntimeResources as RuntimeBundle } from "../../runtime/node-runtime-resources.js";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { getInstalledPluginStorePath, type McpServerConfig } from "@vykor/host-config";

import { computePluginBehaviorDigest, installLocalNativePlugin, installedPluginKey, loadNativePlugin, updateInstalledPluginStore, validateNativePlugin, type LoadedNativePlugin } from "@vykor/plugins";
import { SkillRegistry } from "@vykor/skills";
import { createVykorRuntime } from "../../runtime/default-runtime.js";
import { createDefaultNodeAgent } from "../../agent/default-agent.js";
import { installRuntimeIntegrations } from "../../runtime/runtime-integrations.js";
import { createPluginCapabilityInventory } from "../plugin-capability-inventory.js";
import { deriveChildCapabilityView } from "../../children/child-agent-options.js";
import { NativeToolHost } from "../native-tools/tool-host.js";

const roots: string[] = [];
const runtimes: RuntimeBundle[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function plugin(id: string, source?: string, servers?: Record<string, McpServerConfig>) {
  const root = mkdtempSync(join(tmpdir(), "plugin-readiness-"));
  roots.push(root);
  mkdirSync(join(root, ".vykor-plugin"));
  writeFileSync(join(root, ".vykor-plugin/plugin.json"), JSON.stringify({
    schemaVersion: 1, id, name: id.split(".").at(-1), version: "1.0.0",
    components: { ...(source ? { tools: ["./tool.mjs"] } : {}), ...(servers ? { mcpServers: ["./mcp.json"] } : {}) },
  }));
  if (source) writeFileSync(join(root, "tool.mjs"), source);
  if (servers) writeFileSync(join(root, "mcp.json"), JSON.stringify({ servers }));
  const validated = await validateNativePlugin(root);
  expect(validated.status).toBe("valid");
  return loadNativePlugin(validated.plugin!);
}

async function install(plugins: LoadedNativePlugin[], hostServers: Record<string, McpServerConfig> = {},
  maintenance?: Pick<Parameters<typeof installRuntimeIntegrations>[0], "initiallyPendingPluginIds" | "isPluginMaintenancePending">) {
  const skillRegistry = new SkillRegistry();
  const digests = await Promise.all(plugins.map(item => computePluginBehaviorDigest(item.root)));
  const configRoot = mkdtempSync(join(tmpdir(), "plugin-host-config-"));
  roots.push(configRoot);
  vi.stubEnv("VYKOR_CONFIG_DIR", configRoot);
  const installations = plugins.map((item, index) => ({ plugin: item, record: {
    id: item.manifest.id, scope: "user" as const, enabled: true, currentVersion: "1.0.0", cachePath: item.root,
    origin: "native" as const, ...(maintenance ? {} : { linkedSourcePath: item.root }),
    behaviorDigest: digests[index], requestedPermissions: [], approvedPermissions: [], installedAt: "now", updatedAt: "now",
  }, behaviorDigest: digests[index] }));
  await updateInstalledPluginStore(getInstalledPluginStorePath(), store => {
    for (const { record } of installations) store.plugins[installedPluginKey(record)] = record;
  });
  const runtime = await createVykorRuntime({
    cwd: roots[0]!, skillRegistry,
    settings: { model: "test", apiFormat: "anthropic", maxTurns: 1, permission: { mode: "default" }, sandbox: { enabled: false }, mcpServers: hostServers },
    configuration: { client: { async *streamMessage() { yield { type: "complete" as const, stopReason: "end_turn" }; } } },
  });
  runtimes.push(runtime);
  const integration = await installRuntimeIntegrations({ cwd: roots[0]!, sessionId: "readiness", settings: runtime.settings, runtime,
    ...maintenance,
    discovery: { skillRegistry, plugins, agentDefinitions: [], warnings: [],
      mcpServers: Object.assign({}, ...plugins.map(item => item.components.mcpServers?.value ?? {}), hostServers),
      pluginCapabilityInventory: createPluginCapabilityInventory(installations),
    },
  });
  return { runtime, ...integration };
}

it("returns the plugin catalog and source validation to the agent host without attaching them to core runtime", async () => {
  const loaded = await plugin("dev.selection", nativeSource);
  const { runtime, pluginSelection } = await install([loaded]);
  expect(runtime).not.toHaveProperty("pluginSelection");
  expect(pluginSelection.candidates).toEqual([expect.objectContaining({ pluginId: "dev.selection", version: "1.0.0", behaviorDigest: expect.any(String) })]);
  const candidate = pluginSelection.candidates[0]!;
  await expect(pluginSelection.validate(candidate)).resolves.toBeUndefined();
  appendFileSync(join(loaded.root, ".vykor-plugin/plugin.json"), "\n");
  await expect(pluginSelection.validate(candidate)).rejects.toThrow("Plugin changed during selection");
});

it("revalidates installed enablement and permissions after a candidate snapshot", async () => {
  const loaded = await plugin("dev.revoked", nativeSource);
  const { pluginSelection } = await install([loaded]);
  const candidate = pluginSelection.candidates[0]!;
  await expect(pluginSelection.validate(candidate)).resolves.toBeUndefined();
  await updateInstalledPluginStore(getInstalledPluginStorePath(), store => { store.plugins["user::dev.revoked"]!.enabled = false; });
  await expect(pluginSelection.validate(candidate)).rejects.toThrow(/available|changed|disabled/);
  await updateInstalledPluginStore(getInstalledPluginStorePath(), store => {
    const record = store.plugins["user::dev.revoked"]!; record.enabled = true; record.requestedPermissions = ["network:fetch"];
  });
  await expect(pluginSelection.validate(candidate)).rejects.toThrow(/permission|changed/);
});

const nativeSource = `export function registerTools() { return [{ name: "ReadyTool", description: "ready", inputSchema: {},
  invoke(input) { if (input.crash) process.exit(17); return { content: [{ type: "text", text: "ready" }] }; }
}]; }`;
const readyServer: McpServerConfig = { type: "stdio", command: process.execPath, args: ["-e", `
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const req = JSON.parse(line); if (req.id === undefined) return;
    if (req.method === 'tools/call' && req.params.arguments.crash) process.exit(19);
    const result = req.method === 'initialize'
      ? { protocolVersion: req.params.protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'ready', version: '1' } }
      : req.method === 'tools/list' ? { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] }
      : req.method === 'tools/call' ? { content: [{ type: 'text', text: 'pong' }] } : { resources: [] };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n');
  });
`] };
const brokenServer: McpServerConfig = { type: "stdio", command: process.execPath, args: ["-e", "process.exit(23)"] };

it("keeps a fenced plugin out of cold activation and warm refresh until commit", async () => {
  const id = "dev.fenced";
  const target = await plugin(id, nativeSource);
  const other = await plugin("dev.other", nativeSource.replaceAll("ReadyTool", "OtherTool"));
  let pending = false;
  const { runtime, pluginSelection, refreshInstalledPlugins, supportsScopedMaintenance } = await install([target, other], {}, {
    initiallyPendingPluginIds: [id], isPluginMaintenancePending: pluginId => pending && pluginId === id,
  });
  expect(runtime.toolRegistry.has("ReadyTool")).toBe(false);
  expect(runtime.toolRegistry.has("OtherTool")).toBe(true);
  expect(supportsScopedMaintenance(id)).toBe(true);
  pending = true;
  (await refreshInstalledPlugins())();
  expect(runtime.toolRegistry.has("ReadyTool")).toBe(false);
  expect(pluginSelection.candidates.map(candidate => candidate.pluginId)).toEqual(["dev.other"]);
  expect(runtime.createRunCapabilityView!([id, "dev.other"]).tools.has("OtherTool")).toBe(true);
  pending = false;
  (await refreshInstalledPlugins())();
  expect(runtime.createRunCapabilityView!(id).tools.has("ReadyTool")).toBe(true);
});

it("keeps an uninstalled plugin out of a prepared refresh that skipped its activation", async () => {
  const id = "dev.uninstalled-before-publish";
  const target = await plugin(id, nativeSource);
  writeFileSync(join(target.root, ".vykor-plugin/plugin.json"), JSON.stringify({
    ...target.manifest, components: { skills: ["./skill.md"] },
  }));
  writeFileSync(join(target.root, "skill.md"), "---\nname: revoked\ndescription: Installation fixture\n---\nA plugin skill.");
  let pending = false;
  const { runtime, pluginSelection, refreshInstalledPlugins, stopInstalledPlugin } = await install([], {}, {
    isPluginMaintenancePending: pluginId => pending && pluginId === id,
  });
  const installTarget = () => installLocalNativePlugin({ sourcePath: target.root, cwd: target.root, scope: "user", approvedPermissions: [] });
  await expect(installTarget()).resolves.toMatchObject({ status: "installed" });

  pending = true;
  const publish = await refreshInstalledPlugins();
  await stopInstalledPlugin(id);
  await updateInstalledPluginStore(getInstalledPluginStorePath(), store => { delete store.plugins[`user::${id}`]; });
  pending = false;
  publish();

  expect(pluginSelection.candidates.map(candidate => candidate.pluginId)).not.toContain(id);
  expect(runtime.createRunCapabilityView!([id]).skills.has("revoked")).toBe(false);

  await expect(installTarget()).resolves.toMatchObject({ status: "installed" });
  (await refreshInstalledPlugins())();
  expect(runtime.createRunCapabilityView!(id).skills.has("revoked")).toBe(true);
});

it("reports only an active Run's bound plugin as busy", async () => {
  const id = "dev.bound";
  const target = await plugin(id, nativeSource);
  const { runtime } = await install([target], {}, { initiallyPendingPluginIds: [] });
  const streaming = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const agent = await createDefaultNodeAgent({
    cwd: target.root, settings: runtime.settings,
    client: { async *streamMessage() {
      streaming.resolve();
      await finish.promise;
      yield { type: "complete", stopReason: "end_turn" };
    } },
  });
  try {
    const host = agent.host.plugins;
    const run = agent.runMessage("finish", { capabilityView: host.createRunCapabilityView(id) });
    await Promise.race([streaming.promise, run.then(() => { throw new Error("Run settled before reaching the model"); })]);
    expect(host.supportsScopedMaintenance!(id)).toBe(true);
    expect(host.isScopedMaintenanceBusy!(id)).toBe(true);
    expect(host.isScopedMaintenanceBusy!("dev.other")).toBe(false);
    finish.resolve();
    await run;
    expect(host.isScopedMaintenanceBusy!(id)).toBe(false);
  } finally {
    finish.resolve();
    await agent.close();
  }
});

it("stops another scoped plugin while the first exit is pending, and awaits both on close", async () => {
  const first = await plugin("dev.slow-exit", nativeSource);
  const second = await plugin("dev.fast-exit", nativeSource.replaceAll("ReadyTool", "OtherTool"));
  const { runtime, stopInstalledPlugin } = await install([first, second]);
  const started = Promise.withResolvers<void>();
  const allowExit = Promise.withResolvers<void>();
  const stop = NativeToolHost.prototype.stop;
  const stopNative = vi.spyOn(NativeToolHost.prototype, "stop").mockImplementation(async function (this: NativeToolHost) {
    if (stopNative.mock.calls.length === 1) {
      started.resolve();
      await allowExit.promise;
    }
    await stop.call(this);
  });
  const slow = stopInstalledPlugin(first.manifest.id, true);
  await started.promise;
  const fast = stopInstalledPlugin(second.manifest.id, true);
  let closed: Promise<void> | undefined;
  let closeFinished = false;
  try {
    await vi.waitFor(() => expect(stopNative).toHaveBeenCalledTimes(2));
    await fast;
    closed = runtime.close().then(() => { closeFinished = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(stopNative).toHaveBeenCalledTimes(2);
    expect(closeFinished).toBe(false);
  } finally {
    allowExit.resolve();
    try { await Promise.all([slow, fast, closed]); }
    finally { stopNative.mockRestore(); }
  }
});

it("keeps the current backend until an explicit stop and can restore the original installation", async () => {
  const id = "dev.refreshable";
  const first = await plugin(id, nativeSource, { added: readyServer });
  writeFileSync(join(first.root, ".vykor-plugin/plugin.json"), JSON.stringify({
    ...first.manifest, components: { ...first.manifest.components, skills: ["./skill.md"], agents: ["./worker.md"] },
  }));
  writeFileSync(join(first.root, "skill.md"), "---\nname: refresh-skill\ndescription: Refresh fixture\n---\nA fixture skill.");
  writeFileSync(join(first.root, "worker.md"), "---\nname: child\ndescription: Refresh fixture\n---\nA fixture child.");
  const replacement = await plugin(id, nativeSource.replace("ReadyTool", "NewTool"), { added: readyServer });
  const { runtime, pluginSelection, refreshInstalledPlugins, stopInstalledPlugin } = await install([]);
  const installVersion = (source: LoadedNativePlugin) => installLocalNativePlugin({
    sourcePath: source.root, cwd: first.root, scope: "user", approvedPermissions: [],
  });

  expect(pluginSelection.candidates).toEqual([]);
  await expect(installVersion(first)).resolves.toMatchObject({ status: "installed" });
  (await refreshInstalledPlugins())();
  const old = runtime.createRunCapabilityView!(id);
  expect([...old.tools.keys()]).toEqual(expect.arrayContaining(["ReadyTool", "mcp__added__ping"]));
  expect(old.skills.has("refresh-skill")).toBe(true);
  expect(old.agents.has(`${id}:child`)).toBe(true);
  const connection = runtime.mcpManager!.getConnection("added");
  expect(connection?.status).toBe("connected");

  await expect(installVersion(replacement)).resolves.toMatchObject({ status: "installed" });
  await expect(refreshInstalledPlugins()).rejects.toThrow("must stop before replacement");
  expect(runtime.createRunCapabilityView!(id).tools.get("ReadyTool")).toMatchObject({
    definitionIdentity: old.tools.get("ReadyTool")!.definitionIdentity,
  });
  expect(runtime.mcpManager!.getConnection("added")).toBe(connection);

  await expect(installVersion(first)).resolves.toMatchObject({ status: "installed" });
  await stopInstalledPlugin(id);
  expect(pluginSelection.candidates.some(candidate => candidate.pluginId === id)).toBe(false);
  expect(runtime.mcpManager!.getConnection("added")).toBeUndefined();
  (await refreshInstalledPlugins())();
  expect(runtime.createRunCapabilityView!(id).tools.has("ReadyTool")).toBe(true);
  expect(runtime.mcpManager!.getConnection("added")).not.toBe(connection);

  const restored = runtime.mcpManager!.getConnection("added");
  vi.spyOn(runtime.mcpManager!, "disconnect").mockRejectedValueOnce(new Error("stop unconfirmed"));
  await expect(stopInstalledPlugin(id)).rejects.toThrow("stop unconfirmed");
  (await refreshInstalledPlugins())();
  expect(pluginSelection.candidates.some(candidate => candidate.pluginId === id)).toBe(false);
  expect(runtime.mcpManager!.getConnection("added")).toBe(restored);

  const stopNative = vi.spyOn(NativeToolHost.prototype, "stop").mockRejectedValueOnce(new Error("native stop unconfirmed"));
  try {
    await expect(stopInstalledPlugin(id)).rejects.toThrow("native stop unconfirmed");
    (await refreshInstalledPlugins())();
    expect(pluginSelection.candidates.some(candidate => candidate.pluginId === id)).toBe(false);
    await stopInstalledPlugin(id);
    expect(stopNative).toHaveBeenCalledTimes(2);
  } finally { stopNative.mockRestore(); }
  await expect(installVersion(replacement)).resolves.toMatchObject({ status: "installed" });
  (await refreshInstalledPlugins())();
  const current = runtime.createRunCapabilityView!(id);
  expect(current.tools.has("ReadyTool")).toBe(false);
  expect(current.skills.has("refresh-skill")).toBe(false);
  expect(current.agents.has(`${id}:child`)).toBe(false);
  expect([...current.tools.keys()]).toEqual(expect.arrayContaining(["NewTool", "mcp__added__ping"]));
  expect(runtime.mcpManager!.getConnection("added")).not.toBe(connection);
});

it("retries a plugin's MCP registration without restarting its native tools", async () => {
  const id = "dev.retry-registration";
  const installed = await plugin(id, nativeSource, { added: readyServer });
  const { runtime, pluginSelection, refreshInstalledPlugins } = await install([]);
  const toolName = "mcp__added__ping";
  runtime.toolRegistry.register({
    name: toolName,
    description: "Temporary host tool",
    inputSchema: { type: "object" },
    async execute() { return { content: [] }; },
  });
  await expect(installLocalNativePlugin({
    sourcePath: installed.root, cwd: installed.root, scope: "user", approvedPermissions: [],
  })).resolves.toMatchObject({ status: "installed" });

  await expect(refreshInstalledPlugins()).rejects.toThrow(/already registered/);
  expect(pluginSelection.candidates).toEqual([]);
  expect(runtime.mcpManager!.getConnection("added")).toBeUndefined();
  const nativeTool = runtime.toolRegistry.get("ReadyTool");
  expect(nativeTool).toBeDefined();

  expect(runtime.toolRegistry.unregister?.(toolName)).toBe(true);
  (await refreshInstalledPlugins())();
  const view = runtime.createRunCapabilityView!(id);
  expect(runtime.toolRegistry.get("ReadyTool")).toBe(nativeTool);
  expect((await view.tools.get(toolName)!.invoke({}, { cwd: installed.root })).content)
    .toEqual([{ type: "text", text: "pong" }]);
});

it.each([
  ["register exception", `export function registerTools() { throw new Error('registration exploded'); }`, /registration exploded/],
  ["registration conflict", nativeSource.replaceAll("ReadyTool", "Read"), /already registered/],
])("rejects a selected plugin after Native Tool %s", async (_name, source, reason) => {
  const { runtime } = await install([await plugin("dev.failed", source as string)]);
  expect(() => runtime.createRunCapabilityView!("dev.failed")).toThrow(reason as RegExp);
  expect(() => runtime.createRunCapabilityView!()).not.toThrow();
});

it("keeps failed MCP diagnostics, rejects a partially prepared plugin, and excludes disconnected host dependencies", async () => {
  const partial = await plugin("dev.partial", nativeSource, { unavailable: brokenServer });
  const working = await plugin("dev.working", undefined, { ready: readyServer });
  const { runtime, getConnections } = await install([partial, working], { hostUnavailable: brokenServer });
  expect(runtime.toolRegistry.has("ReadyTool")).toBe(true);
  expect(getConnections().find(item => item.name === "unavailable")).toMatchObject({ status: "error", error: expect.any(Error) });
  expect(() => runtime.createRunCapabilityView!("dev.partial")).toThrow(/dev.partial.*unavailable.*closed/i);
  const ordinary = runtime.createRunCapabilityView!();
  expect(ordinary.mcpServers.size).toBe(0);
  const child = deriveChildCapabilityView(ordinary, { description: "test", prompt: "test", agent: "worker", cwd: roots[0]!, requiredMcpServers: ["hostUnavailable"] })!;
  expect([...child.mcpServers.keys()]).toEqual([]);
  expect([...child.mcpAuthServers!.keys()]).toEqual(["mcp:hostUnavailable"]);
  const selected = runtime.createRunCapabilityView!("dev.working");
  expect([...selected.mcpServers.keys()]).toEqual(["plugin:dev.working:mcp:ready"]);
  expect((await selected.tools.get("mcp__ready__ping")!.invoke({}, { cwd: roots[0]! })).content).toEqual([{ type: "text", text: "pong" }]);
  const multiple = runtime.createRunCapabilityView!(["dev.partial", "dev.working"]);
  expect([...multiple.pluginIds!]).toEqual(["dev.working"]);
  expect(multiple.tools.has("ReadyTool")).toBe(false);
  expect([...multiple.mcpServers.keys()]).toEqual(["plugin:dev.working:mcp:ready"]);
});

it("allows a prepared Native Tool and rejects the next Run after its host crashes", async () => {
  const { runtime } = await install([await plugin("dev.crash", nativeSource)]);
  const view = runtime.createRunCapabilityView!("dev.crash");
  const tool = view.tools.get("ReadyTool")!;
  expect((await tool.invoke({}, { cwd: roots[0]!, capabilityView: view })).content).toEqual([{ type: "text", text: "ready" }]);
  await expect(tool.invoke({ crash: true }, { cwd: roots[0]!, capabilityView: view })).rejects.toThrow(/exited/);
  expect(() => runtime.createRunCapabilityView!("dev.crash")).toThrow(/dev.crash.*exited/);
  expect(() => runtime.createRunCapabilityView!()).not.toThrow();
});

it("rejects the next plugin Run after an established MCP connection closes", async () => {
  const { runtime, getConnections } = await install([await plugin("dev.remote", undefined, { remote: readyServer })]);
  const view = runtime.createRunCapabilityView!("dev.remote");
  const result = await view.tools.get("mcp__remote__ping")!.invoke({ crash: true }, { cwd: roots[0]! });
  expect(result.isError).toBe(true);
  expect(getConnections().find(item => item.name === "remote")?.status).not.toBe("connected");
  expect(() => runtime.createRunCapabilityView!("dev.remote")).toThrow(/dev.remote.*remote.*closed/i);
  expect(runtime.createRunCapabilityView!().mcpServers.size).toBe(0);
  expect(runtime.createRunCapabilityView!().tools.has("mcp__remote__ping")).toBe(false);
});

it.each(["tools/list", "resources/list"])("retains MCP %s failures and rejects the selected plugin", async (method) => {
  const server = { ...readyServer, args: ["-e", readyServer.args![1]!.replace(
    "if (req.id === undefined) return;",
    `if (req.id === undefined) return;
     if (req.method === '${method}') {
       process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32000, message: 'catalog unavailable' } }) + '\\n');
       return;
     }`,
  )] };
  const { runtime, getConnections } = await install([await plugin("dev.catalog", undefined, { catalog: server })]);
  const connection = getConnections().find(item => item.name === "catalog")!;
  expect(method === "tools/list" ? connection.toolError : connection.resourceError).toMatchObject({ message: expect.stringContaining("catalog unavailable") });
  expect(() => runtime.createRunCapabilityView!("dev.catalog")).toThrow(/dev.catalog.*catalog.*catalog unavailable/);
  expect(() => runtime.createRunCapabilityView!()).not.toThrow();
});

it("accepts a resource-only MCP server that does not implement tools/list", async () => {
  const server = { ...readyServer, args: ["-e", readyServer.args![1]!
    .replace("tools: {}, resources: {}", "resources: {}")
    .replace("if (req.id === undefined) return;", `if (req.id === undefined) return;
      if (req.method === 'tools/list') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } }) + '\\n');
        return;
      }`)] };
  const { runtime, getConnections } = await install([await plugin("dev.resources", undefined, { resources: server })]);
  expect(getConnections()[0]).toMatchObject({ status: "connected", tools: [] });
  expect(runtime.createRunCapabilityView!("dev.resources").mcpServers.has("plugin:dev.resources:mcp:resources")).toBe(true);
});

it("does not mark MCP connected when the process exits during catalog initialization", async () => {
  const server = { ...readyServer, args: ["-e", readyServer.args![1]!.replace(
    "if (req.id === undefined) return;", "if (req.id === undefined) return; if (req.method === 'tools/list') process.exit(29);",
  )] };
  const { runtime, getConnections } = await install([await plugin("dev.exited", undefined, { exited: server })]);
  expect(getConnections()[0]?.status).toBe("error");
  expect(() => runtime.createRunCapabilityView!("dev.exited")).toThrow(/exited.*closed/i);
});
