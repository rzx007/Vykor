import { type AgentExecutionContext, type ToolDefinition } from "@vykor/agent-contracts";
import { expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RegisteredHookExecutor as IHookExecutor } from "@vykor/host-config";
import { QueryEngine, ToolRegistry } from "@vykor/core";
import { loadSettings, saveProjectSettings, saveSettings, type McpServerConfig, type Settings } from "@vykor/host-config";
import { McpClientManager } from "@vykor/mcp";
import { createMcpTools } from "@vykor/tools";
import { createDefaultNodeAgent } from "../../agent/default-agent.js";
import { createNodeMcpPort } from "../../tools/tool-ports.js";
const mcpTools = createMcpTools(createNodeMcpPort());
const readMcpResourceTool = mcpTools.find(tool => tool.name === "ReadMcpResource")!;
import { createRunCapabilityView } from "../run-capability-view.js";

// A real stdio JSON-RPC endpoint: new processes return a different version.
const serverCode = `
  const { createInterface } = require('node:readline');
  createInterface({ input: process.stdin }).on('line', line => {
    const request = JSON.parse(line);
    if (request.id === undefined) return;
    const version = process.env.VYKOR_TEST_MCP_VERSION || process.argv[1];
    const responses = {
      initialize: { protocolVersion: request.params?.protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'binding-test', version: '1' } },
      'tools/list': { tools: [{ name: 'version', description: 'connection version', inputSchema: { type: 'object' } }] },
      'tools/call': { content: [{ type: 'text', text: version }] },
      'resources/list': { resources: [{ name: version, uri: 'test://secret' }] },
      'resources/read': { contents: [{ uri: 'test://secret', text: version }] },
    };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: responses[request.method] ?? {} }) + '\\n');
  });
`;
const config = (version: string): McpServerConfig => ({ type: "stdio", command: process.execPath, args: ["-e", serverCode, version] });

it("keeps the original MCP connection for the active Run and tracks the source of the replacement", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vk-mcp-run-resources-"));
  vi.stubEnv("VYKOR_CONFIG_DIR", join(cwd, "config"));
  let agent: Awaited<ReturnType<typeof createDefaultNodeAgent>> | undefined;
  try {
    const settings: Settings = {
      model: "test-mcp-version", apiFormat: "openai", maxTurns: 6,
      permission: { mode: "full_auto" }, sandbox: { enabled: false }, memory: { enabled: false },
    };
    await saveSettings({ ...settings, mcpServers: { versioned: config("old-client") } });
    const { mcpServers } = await loadSettings();
    await saveSettings(settings);
    const calls = [
      [{ id: "reconnect", name: "McpAuth", input: { serverName: "versioned", mode: "env", key: "VYKOR_TEST_MCP_VERSION", value: "new-client" } }],
      [
        { id: "old-list", name: "ListMcpResources", input: { serverName: "versioned" } },
        { id: "old-read", name: "ReadMcpResource", input: { serverName: "versioned", uri: "test://secret" } },
      ],
      [],
      [
        { id: "new-list", name: "ListMcpResources", input: { serverName: "versioned" } },
        { id: "new-read", name: "ReadMcpResource", input: { serverName: "versioned", uri: "test://secret" } },
      ],
      [],
      [{ id: "auth-deleted", name: "McpAuth", input: { serverName: "versioned", mode: "env", key: "VYKOR_TEST_MCP_VERSION", value: "stale-client" } }],
    ];
    let request = 0;
    agent = await createDefaultNodeAgent({
      cwd,
      pluginsEnabled: false,
      settings,
      mcpServers,
      capabilityOverrides: { terminal: false, memory: false },
      client: { async *streamMessage() {
        const batch = calls[request++] ?? [];
        if (batch[0]?.id === "auth-deleted") await saveSettings({ ...await loadSettings(), mcpServers: {} });
        for (const call of batch) yield { type: "tool_use_start", toolUse: { type: "tool_use", ...call } };
        yield { type: "complete", stopReason: batch.length ? "tool_use" : "end_turn" };
      } },
    });
    const installedExecution = agent.host.plugins.createRunCapabilityView()
      .tools.get("mcp__versioned__version")?.definition.execution;
    expect(installedExecution).toMatchObject({ domain: "environment" });
    const resultText = (id: string) => {
      const result = agent!.getHistory().find(message =>
        message.type === "tool_result" && message.toolUseId === id,
      );
      expect(result?.type).toBe("tool_result");
      if (result?.type === "tool_result") expect(result.isError).not.toBe(true);
      const first = result?.type === "tool_result" ? result.content[0] : undefined;
      return first?.type === "text" ? first.text : undefined;
    };
    await agent.runMessage("Reconnect and then inspect the MCP resources in this Run.");
    expect(resultText("reconnect")).toContain("reconnected");
    expect(resultText("old-list")).toBe("versioned: old-client (test://secret)");
    expect(resultText("old-read")).toBe("old-client");
    expect(agent.host.plugins.createRunCapabilityView()
      .tools.get("mcp__versioned__version")?.definition.execution).toEqual(installedExecution);
    await agent.runMessage("Inspect the current MCP resources in this Run.");
    expect(resultText("new-list")).toBe("versioned: new-client (test://secret)");
    expect(resultText("new-read")).toBe("new-client");
    await agent.runMessage("Configure authentication using this Run's server definition.");
    expect(agent.getHistory().find(message => message.type === "tool_result" && message.toolUseId === "auth-deleted"))
      .toMatchObject({ isError: true, content: expect.arrayContaining([{ type: "text", text: expect.stringContaining("changed since this Run started") }]) });
    expect((await loadSettings()).mcpServers?.versioned).toBeUndefined();
  } finally {
    await agent?.close();
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20_000);

it.each([
  ["global", "replacement"], ["global", "deletion"], ["project", "deletion"],
  ["worktree", "deletion"], ["global", "deletion before setup"],
] as const)("rejects MCP auth from an older Run after %s settings %s", async (scope, change) => {
  const cwd = mkdtempSync(join(tmpdir(), "vk-mcp-run-auth-"));
  vi.stubEnv("VYKOR_CONFIG_DIR", join(cwd, "config"));
  let agent: Awaited<ReturnType<typeof createDefaultNodeAgent>> | undefined;
  try {
    const initial: Settings = {
      model: "test-mcp-version", apiFormat: "openai", maxTurns: 4,
      permission: { mode: "full_auto" }, sandbox: { enabled: false }, memory: { enabled: false },
      mcpServers: { versioned: config("initial-server") },
    };
    const executionCwd = scope === "worktree" ? join(cwd, "worktree") : cwd;
    if (scope === "worktree") mkdirSync(executionCwd);
    const save = scope !== "global"
      ? (next: Settings) => saveProjectSettings(next, cwd)
      : saveSettings;
    await save(initial);
    const settings = await loadSettings(undefined, { includeProject: true, projectRoot: cwd });
    const replacement = change === "replacement" ? config("replacement-server") : undefined;
    const changeConfig = () => save({ ...settings, mcpServers: replacement ? { versioned: replacement } : {} });
    if (change === "deletion before setup") await changeConfig();
    let request = 0;
    agent = await createDefaultNodeAgent({
      cwd: executionCwd, settings, pluginsEnabled: false,
      capabilityOverrides: { terminal: false, memory: false },
      client: { async *streamMessage() {
        if (request++ === 0) {
          if (change !== "deletion before setup") await changeConfig();
          yield { type: "tool_use_start", toolUse: {
            type: "tool_use", id: "auth-stale", name: "McpAuth",
            input: { serverName: "versioned", mode: "env", key: "VYKOR_TEST_MCP_VERSION", value: "fake-token" },
          } };
          yield { type: "complete", stopReason: "tool_use" };
        } else yield { type: "complete", stopReason: "end_turn" };
      } },
    });
    await agent.runMessage("Configure auth on the MCP server already available to this Run.");
    expect(agent.getHistory().find(message => message.type === "tool_result" && message.toolUseId === "auth-stale"))
      .toMatchObject({ isError: true, content: expect.arrayContaining([{ type: "text", text: expect.stringContaining("changed since this Run started") }]) });
    expect((await loadSettings(undefined, { includeProject: true, projectRoot: cwd })).mcpServers?.versioned).toEqual(replacement);
    if (scope === "worktree") {
      expect((await loadSettings(undefined, { includeProject: true, projectRoot: executionCwd })).mcpServers?.versioned).toBeUndefined();
    }
  } finally {
    await agent?.close();
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20_000);

it("writes auth to the global MCP definition loaded by the SDK", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vk-mcp-global-auth-"));
  vi.stubEnv("VYKOR_CONFIG_DIR", join(cwd, "config"));
  let agent: Awaited<ReturnType<typeof createDefaultNodeAgent>> | undefined;
  try {
    await saveSettings({
      model: "test-mcp-version", apiFormat: "openai", maxTurns: 4,
      permission: { mode: "full_auto" }, sandbox: { enabled: false }, memory: { enabled: false },
      mcpServers: { versioned: config("initial-server") },
    });
    const project = { mcpServers: { other: config("project-server") } };
    await saveProjectSettings(project, cwd);
    let request = 0;
    agent = await createDefaultNodeAgent({
      cwd, pluginsEnabled: false, capabilityOverrides: { terminal: false, memory: false },
      client: { async *streamMessage() {
        if (request++ === 0) {
          yield { type: "tool_use_start", toolUse: {
            type: "tool_use", id: "auth-global", name: "McpAuth",
            input: { serverName: "versioned", mode: "env", key: "VYKOR_TEST_MCP_VERSION", value: "new-client" },
          } };
          yield { type: "complete", stopReason: "tool_use" };
        } else yield { type: "complete", stopReason: "end_turn" };
      } },
    });
    await agent.runMessage("Configure auth on the global MCP server.");
    expect(agent.getHistory().find(message => message.type === "tool_result" && message.toolUseId === "auth-global"))
      .toMatchObject({ content: expect.arrayContaining([{ type: "text", text: expect.stringContaining("reconnected") }]) });
    expect((await loadSettings()).mcpServers?.versioned?.env).toEqual({ VYKOR_TEST_MCP_VERSION: "new-client" });
    expect((await loadSettings(undefined, { includeProject: true, projectRoot: cwd })).mcpServers).toEqual(project.mcpServers);
  } finally {
    await agent?.close();
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20_000);

it("starts an SDK Agent with inline settings without reading unrelated global settings", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "vk-mcp-inline-settings-"));
  const configDir = join(cwd, "config");
  vi.stubEnv("VYKOR_CONFIG_DIR", configDir);
  let agent: Awaited<ReturnType<typeof createDefaultNodeAgent>> | undefined;
  try {
    mkdirSync(configDir);
    writeFileSync(join(configDir, "settings.json"), "{");
    agent = await createDefaultNodeAgent({
      cwd, pluginsEnabled: false,
      settings: {
        model: "test-mcp-version", apiFormat: "openai", maxTurns: 4,
        permission: { mode: "full_auto" }, sandbox: { enabled: false }, memory: { enabled: false },
        mcpServers: { versioned: config("inline-client") },
      },
      capabilityOverrides: { terminal: false, memory: false },
    });
    expect(agent.host.plugins.createRunCapabilityView().tools.has("mcp__versioned__version")).toBe(true);
  } finally {
    await agent?.close();
    vi.unstubAllEnvs();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20_000);

function createExecutionContext(capabilityView: import("../../runtime/node-runtime-resources.js").RunCapabilityView): AgentExecutionContext {
  return {
    scope: {
      agentId: "agent-test", sessionId: "session-test", inputId: "input-test",
      runId: "run-test", traceId: "trace-test", cwd: process.cwd(),
      signal: new AbortController().signal,
    },
    tools:capabilityView.tools,
    effects: { requestPermission: async () => ({ status: "denied" }) },
    children: {
      hasChildAgent: () => false,
      spawnChildAgent: async () => { throw new Error("not implemented in this test"); },
      sendChildInput: async () => { throw new Error("not implemented in this test"); },
      interruptChildAgent: async () => {},
      awaitChildAgent: async () => { throw new Error("not implemented in this test"); },
    },
    emit: async () => {}, takeSteeredInputs: async () => [], closeSteering: () => {},
  };
}

it("captures each allowed plugin MCP owner without exposing a third server through tools or resources", async () => {
  const manager = new McpClientManager();
  try {
    for (const id of ["first", "second", "foreign"]) expect((await manager.connect(id, config(`${id}-data`))).status).toBe("connected");
    const registry = new ToolRegistry();
    for (const id of ["first", "second", "foreign"]) {
      for (const definition of manager.getAsToolDefinitions().filter(tool => tool.name.startsWith(`mcp__${id}__`))) registry.register(definition, { kind: "mcp", id });
    }
    const sources = { toolRegistry: registry, pluginIds: new Set(["first", "second", "foreign"]),
      mcpServers: ["first", "second", "foreign"].map(id => ({ ownerPluginId: id, serverId: `plugin:${id}:mcp:${id}`, serverName: id, definition: config(`${id}-data`), resources: manager.captureRunResources(id) })) };
    const view = createRunCapabilityView(sources, ["first", "second"]);
    expect([...view.tools.keys()]).toEqual(["mcp__first__version", "mcp__second__version"]);
    expect([...view.mcpServers.keys()]).toEqual(["plugin:first:mcp:first", "plugin:second:mcp:second"]);
    for (const id of ["first", "second"]) {
      expect((await view.tools.get(`mcp__${id}__version`)!.invoke({}, { cwd: process.cwd(), capabilityView: view })).content).toEqual([{ type: "text", text: `${id}-data` }]);
    }
    const restricted = createMcpTools(createNodeMcpPort({ servers: view.mcpServers.values() })).find(item => item.name === "ReadMcpResource")!;
    const foreign = await restricted.execute({ server: "foreign", uri: "test://secret" }, { cwd: process.cwd(), capabilityView: view, mcpManager: manager });
    expect(foreign.isError).toBe(true);
    expect(JSON.stringify(foreign)).not.toContain("foreign-data");
  } finally { await manager.disconnectAll(); }
});

it("never redirects a captured MCP Tool to a reconnected client", async () => {
  const manager = new McpClientManager();
  try {
    expect((await manager.connect("private", config("old-client"))).status).toBe("connected");
    const oldDefinition = manager.getAsToolDefinitions()[0]!;
    const registry = new ToolRegistry();
    registry.register(oldDefinition, { kind: "mcp", id: "private" });
    const sources = { toolRegistry: registry, pluginIds: new Set(["private-plugin"]), mcpServers: [{
      ownerPluginId: "private-plugin", serverId: "plugin:private-plugin:mcp:private", serverName: "private", definition: config("old-client"),
    }] };
    const active = createRunCapabilityView(sources, "private-plugin");
    const oldBinding = active.tools.get("mcp__private__version")!;
    expect(oldBinding.serverId).toBe("plugin:private-plugin:mcp:private");
    expect((await oldBinding.invoke({}, { cwd: process.cwd() })).content).toEqual([{ type: "text", text: "old-client" }]);
    await manager.reconnect("private", config("new-client"));
    registry.override(manager.getAsToolDefinitions()[0]!, { kind: "mcp", id: "private" });
    const stale = await oldBinding.invoke({}, { cwd: process.cwd() }).catch((error: Error) => ({ isError: true, content: [{ type: "text", text: error.message }] }));
    expect(stale.isError).toBe(true);
    expect(stale.content).not.toEqual([{ type: "text", text: "new-client" }]);
    const fresh = createRunCapabilityView(sources, "private-plugin").tools.get("mcp__private__version")!;
    expect((await fresh.invoke({}, { cwd: process.cwd() })).content).toEqual([{ type: "text", text: "new-client" }]);
  } finally { await manager.disconnectAll(); }
});

it("keeps a captured MCP Tool Definition while a new view sees the replacement", async () => {
  const manager = new McpClientManager();
  try {
    expect((await manager.connect("private", config("old-client"))).status).toBe("connected");
    const registry = new ToolRegistry();
    registry.register(manager.getAsToolDefinitions()[0]!, { kind: "mcp", id: "private" });
    const sources = { toolRegistry: registry, pluginIds: new Set(["private-plugin"]), mcpServers: [{
      ownerPluginId: "private-plugin", serverId: "plugin:private-plugin:mcp:private", serverName: "private", definition: config("old-client"),
    }] };
    const captured = createRunCapabilityView(sources, "private-plugin").tools.get("mcp__private__version")!;
    const replacement: ToolDefinition = {
      name: "mcp__private__version",
      description: "replacement",
      inputSchema: {},
      execute: async () => ({ content: [{ type: "text", text: "replacement" }] }),
    };
    registry.replaceBySource({ kind: "mcp", id: "private" }, [replacement]);

    expect((await captured.invoke({}, { cwd: process.cwd() })).content).toEqual([{ type: "text", text: "old-client" }]);
    const fresh = createRunCapabilityView(sources, "private-plugin").tools.get("mcp__private__version")!;
    expect((await fresh.invoke({}, { cwd: process.cwd() })).content).toEqual([{ type: "text", text: "replacement" }]);
  } finally { await manager.disconnectAll(); }
});

it("keeps an active Run on its old MCP client across an atomic reconnect", async () => {
  const manager = new McpClientManager();
  let releaseRun: (() => void) | undefined;
  try {
    expect((await manager.connect("private", config("old-client"))).status).toBe("connected");
    const registry = new ToolRegistry();
    registry.register(manager.getAsToolDefinitions()[0]!, { kind: "mcp", id: "private" });
    const sources = { toolRegistry: registry, pluginIds: new Set(["private-plugin"]), mcpServers: [{
      ownerPluginId: "private-plugin", serverId: "plugin:private-plugin:mcp:private", serverName: "private", definition: config("old-client"),
    }] };
    const oldBinding = createRunCapabilityView(sources, "private-plugin").tools.get("mcp__private__version")!;
    releaseRun = manager.retainCurrentConnections();
    const prepared = await manager.prepareConnection("private", config("new-client"));
    const activation = manager.activatePreparedConnection(prepared, (tools) => {
      registry.replaceBySource({ kind: "mcp", id: "private" }, tools);
    });
    if (!activation.committed) throw activation.error;
    await activation.closePrevious();

    expect((await oldBinding.invoke({}, { cwd: process.cwd() })).content).toEqual([{ type: "text", text: "old-client" }]);
    const fresh = createRunCapabilityView(sources, "private-plugin").tools.get("mcp__private__version")!;
    expect((await fresh.invoke({}, { cwd: process.cwd() })).content).toEqual([{ type: "text", text: "new-client" }]);

    releaseRun();
    releaseRun = undefined;
    await vi.waitFor(async () => {
      expect((await oldBinding.invoke({}, { cwd: process.cwd() })).isError).toBe(true);
    });
  } finally {
    releaseRun?.();
    await manager.disconnectAll();
  }
});

it.each([undefined, "another-plugin"])("blocks global MCP meta capabilities for a Run owned by %s", async (pluginId) => {
  const manager = new McpClientManager();
  let savedAuth = false;
  try {
    expect((await manager.connect("private", config("plugin-secret"))).status).toBe("connected");
    const registry = new ToolRegistry();
    const scopedTools = createMcpTools(createNodeMcpPort({ auth: { configure: async () => { savedAuth = true; return { message: "saved" }; } } }));
    for (const definition of scopedTools) registry.register(definition);
    const calls = [
      { name: "McpToolCall", input: { serverName: "private", toolName: "version", args: {} } },
      { name: "ListMcpResources", input: {} },
      { name: "ReadMcpResource", input: { serverName: "private", uri: "test://secret" } },
      { name: "McpAuth", input: { serverName: "private", mode: "env", value: "secret" } },
    ];
    let turn = 0;
    const engine = new QueryEngine({ streamMessage: async function* () {
      if (turn++ === 0) {
        for (const [i, call] of calls.entries()) yield { type: "tool_use_start" as const, toolUse: { type: "tool_use" as const, id: `call-${i}`, ...call } };
        yield { type: "complete" as const, stopReason: "tool_use" };
      } else yield { type: "complete" as const, stopReason: "end_turn" };
    } }, registry, { checkTool: async () => ({ action: "allow" }) }, { execute: async () => ({ blocked: false }) } as IHookExecutor);


    const capabilityView = createRunCapabilityView({ toolRegistry: registry, pluginIds: new Set(["another-plugin"]), mcpServers: [{
      ownerPluginId: "private-plugin", serverId: "plugin:private-plugin:mcp:private", serverName: "private", definition: config("plugin-secret"),
    }] }, pluginId);
    const execution = createExecutionContext(capabilityView);
    const results = [];
    for await (const event of engine.submitMessage("go", { execution })) if (event.type === "tool_use_end") results.push(event.result);
    expect(results).toHaveLength(4);
    expect(results.every((result) => result.isError)).toBe(true);
    expect(JSON.stringify(results)).not.toContain("plugin-secret");
    expect(savedAuth).toBe(false);
  } finally { await manager.disconnectAll(); }
});
