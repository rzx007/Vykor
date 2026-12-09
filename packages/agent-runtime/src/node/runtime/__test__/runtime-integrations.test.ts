import { describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActiveMcpRuntimeHandle, McpRuntimeRegistry } from "@vykor/mcp";
import type { McpOAuthCredentialRecord, McpServerConfig, McpServerIdentity } from "@vykor/host-config";
import { loadSettings, saveProjectSettings, saveSettings } from "@vykor/host-config";
import { McpClientManager, McpOAuthRuntime } from "@vykor/mcp";

import {
  createMcpRuntimeHandle,
  resolvePluginMcpEnvironment,
  filterEnabledMcpServers,
  selectMcpServersForEnvironment,
  type CreateMcpRuntimeHandleInput,
  type McpConnectionSource,
} from "../runtime-integrations.js";
import { createDefaultNodeAgent } from "../../agent/default-agent.js";

const SERVERS = {
  local: { type: "stdio" as const, command: "node" },
  remote: { type: "http" as const, url: "https://mcp.example.test" },
};

it("resolves exact plugin workspace/session placeholders without interpolating arbitrary strings", () => {
  expect(resolvePluginMcpEnvironment({ workspace: "${VYKOR_WORKSPACE_ROOT}", session: "${VYKOR_SESSION_ID}",
    literal: "prefix-${VYKOR_WORKSPACE_ROOT}", data: "/data/plugin" }, { cwd: "D:/workspace", sessionId: "session" }))
    .toEqual({ workspace: "D:/workspace", session: expect.stringMatching(/^[a-f0-9]{64}$/), literal: "prefix-${VYKOR_WORKSPACE_ROOT}", data: "/data/plugin" });
});

it("publishes owning project skill changes after preparing a plugin refresh in a separate worktree", async () => {
  const root = await mkdtemp(join(tmpdir(), "vk-worktree-skills-"));
  const projectSkillRoot = join(root, "project");
  const cwd = join(root, "worktree");
  const name = "project-skill";
  const directory = join(projectSkillRoot, ".vykor", "skills", name);
  const file = join(directory, "SKILL.md");
  const header = `---\nname: ${name}\ndescription: A project skill\n---\n`;
  vi.stubEnv("VYKOR_CONFIG_DIR", join(root, "config"));
  let agent: Awaited<ReturnType<typeof createDefaultNodeAgent>> | undefined;
  try {
    await mkdir(cwd);
    await mkdir(directory, { recursive: true });
    await writeFile(file, header + "Original project contents.");
    agent = await createDefaultNodeAgent({
      cwd, projectSkillRoot, pluginsEnabled: false,
      settings: { model: "test", apiFormat: "anthropic", maxTurns: 1, permission: { mode: "default" } },
      capabilityOverrides: { terminal: false, memory: false },
    });
    const plugins = agent.host.plugins;
    const beforeRefresh = plugins.createRunCapabilityView();
    expect(beforeRefresh.skills.get(name)?.definition.content).toEqual(expect.stringContaining("Original project contents."));

    await writeFile(file, header + "Updated project contents.");
    const publish = await plugins.refreshInstalledPlugins!();
    expect(plugins.createRunCapabilityView().skills.get(name)?.definition.content).toContain("Original project contents.");

    publish!();
    expect(plugins.createRunCapabilityView().skills.get(name)?.definition.content).toEqual(expect.stringContaining("Updated project contents."));
    expect(beforeRefresh.skills.get(name)?.definition.content).toEqual(expect.stringContaining("Original project contents."));
  } finally {
    await agent?.close();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

describe("MCP execution domains", () => {
  it("honors an owning project's empty MCP list when reconciling a worktree", async () => {
    const projectRoot = await mkdtemp(join(tmpdir(), "vk-worktree-mcp-"));
    const cwd = join(projectRoot, "worktree");
    vi.stubEnv("VYKOR_CONFIG_DIR", join(projectRoot, "config"));
    const prepare = vi.spyOn(McpClientManager.prototype, "prepareConnection").mockRejectedValue(new Error("fixture"));
    let agent: Awaited<ReturnType<typeof createDefaultNodeAgent>> | undefined;
    let handle: ActiveMcpRuntimeHandle | undefined;
    const registry = {
      register: (value: ActiveMcpRuntimeHandle) => { handle = value; return () => undefined; },
      currentGeneration: () => 0,
      currentNamedGeneration: () => 0,
    } as McpRuntimeRegistry;
    try {
      await mkdir(cwd);
      await saveProjectSettings({ mcpServers: {} }, projectRoot);
      const settings = await loadSettings(undefined, { includeProject: true, projectRoot });
      agent = await createDefaultNodeAgent({
        cwd, mcpSettingsRoot: projectRoot, settings, pluginsEnabled: false,
        mcpRuntimeRegistry: registry, capabilityOverrides: { terminal: false, memory: false },
      });
      await saveSettings({ ...settings, mcpServers: { remote: SERVERS.remote } });
      await handle!.reconcileGlobal("remote", 0);
      expect(prepare).not.toHaveBeenCalled();
    } finally {
      await agent?.close();
      prepare.mockRestore();
      vi.unstubAllEnvs();
      await rm(projectRoot, { recursive: true, force: true });
    }
  });

  it("starts an ordinary daemon run before a slow optional MCP finishes", async () => {
    const slow = Promise.withResolvers<never>();
    const connectionSignal = Promise.withResolvers<AbortSignal>();
    const prepare = vi.spyOn(McpClientManager.prototype, "prepareConnection")
      .mockImplementation((_name, _config, signal) => {
        connectionSignal.resolve(signal!);
        return slow.promise;
      });
    const recordFailure = vi.spyOn(McpClientManager.prototype, "recordFailedConnection");
    const streamMessage = vi.fn(async function* () {
      yield { type: "text_delta" as const, delta: "ready" };
      yield { type: "complete" as const, stopReason: "end_turn" as const };
    });
    const registry = {
      register: () => () => undefined,
      currentGeneration: () => 0,
      currentNamedGeneration: () => 0,
    } as McpRuntimeRegistry;
    const creating = createDefaultNodeAgent({
      cwd: process.cwd(),
      pluginsEnabled: false,
      client: { streamMessage },
      settings: { model: "test", apiFormat: "anthropic", maxTurns: 1, permission: { mode: "default" } },
      mcpServers: { slow: SERVERS.remote },
      mcpRuntimeRegistry: registry,
      capabilityOverrides: { terminal: false, memory: false },
    });
    try {
      await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce(), { timeout: 10_000 });
      const agent = await Promise.race([
        creating,
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error("Agent waited for optional MCP")), 3_000).unref();
        }),
      ]);
      expect((await agent.runMessage("hello")).status).toBe("completed");
      expect(streamMessage).toHaveBeenCalledOnce();
      const signal = await connectionSignal.promise;
      const closing = agent.close();
      await vi.waitFor(() => expect(signal.aborted).toBe(true));
      slow.reject(new Error("late failure"));
      await expect(slow.promise).rejects.toThrow("late failure");
      await closing;
      expect(recordFailure).not.toHaveBeenCalled();
    } finally {
      // Release the simulated connection even if startup still blocks on MCP.
      slow.reject(new Error("fixture closed"));
      await (await creating).close();
      recordFailure.mockRestore();
      prepare.mockRestore();
    }
  });

  it("does not classify an explicitly supplied host server as global", async () => {
    let handle: ActiveMcpRuntimeHandle | undefined;
    const registry = {
      register: (value: ActiveMcpRuntimeHandle) => { handle = value; return () => undefined; },
      currentGeneration: () => 0,
      currentNamedGeneration: () => 0,
    } as McpRuntimeRegistry;
    const agent = await createDefaultNodeAgent({
      cwd: process.cwd(),
      pluginsEnabled: false,
      client: { streamMessage: async function* () { yield { type: "complete" as const, stopReason: "end_turn" }; } },
      settings: { model: "test", apiFormat: "anthropic", maxTurns: 1, permission: { mode: "default" } },
      mcpServers: { explicit: { type: "http", url: "https://explicit.example/mcp", enabled: false } },
      mcpRuntimeRegistry: registry,
      capabilityOverrides: { terminal: false, memory: false },
    });
    try {
      expect(handle?.identity("explicit")).toBeUndefined();
    } finally {
      await agent.close();
    }
  });

  it("keeps all configured transports for local execution", () => {
    expect(selectMcpServersForEnvironment(SERVERS)).toEqual(SERVERS);
  });

  it("keeps stdio and remote MCP in a networked WSL environment", () => {
    expect(selectMcpServersForEnvironment(SERVERS, {
      kind: "wsl",
      networkMode: "host",
    })).toEqual(SERVERS);
  });

  it("keeps stdio MCP but removes remote MCP in a network-isolated WSL environment", () => {
    expect(selectMcpServersForEnvironment(SERVERS, {
      kind: "wsl",
      networkMode: "none",
    })).toEqual({ local: SERVERS.local });
  });

  it("keeps only enabled MCP servers for a new session", () => {
    expect(filterEnabledMcpServers(SERVERS)).toEqual(SERVERS);
    expect(filterEnabledMcpServers({
      ...SERVERS,
      disabled: { type: "stdio", command: "node", enabled: false },
      explicit: { type: "http", url: "https://mcp.example.test", enabled: true },
    })).toEqual({
      ...SERVERS,
      explicit: { type: "http", url: "https://mcp.example.test", enabled: true },
    });
  });
});

const linearIdentity: McpServerIdentity = {
  name: "linear",
  transport: "http",
  endpoint: "https://mcp.linear.app/mcp",
  endpointFingerprint: "fingerprint-linear",
};

const usableCredential: McpOAuthCredentialRecord = {
  serverUrl: "https://mcp.linear.app/mcp",
  revision: 1,
  binding: {
    issuer: "https://auth.linear.app",
    redirectUri: "http://127.0.0.1/cb",
    authorizationEndpoint: "https://auth.linear.app/a",
    tokenEndpoint: "https://auth.linear.app/t",
  },
  registration: { client_id: "client" },
  tokens: { accessToken: "token", tokenType: "Bearer", scope: ["read"] },
};

function createHandle(options: {
  config?: Record<string, unknown>;
  credential?: McpOAuthCredentialRecord;
  connection?: { status: string } | undefined;
  generation?: number | (() => number);
  namedGeneration?: number | (() => number);
  onCredentialGet?: () => void;
  source?: McpConnectionSource;
  projectOverrides?: boolean;
  globalConfig?: McpServerConfig | undefined;
  resolveGlobalServer?: () => Promise<McpServerConfig | undefined>;
} = {}) {
  const stageAndActivate = vi.fn<CreateMcpRuntimeHandleInput["stageAndActivate"]>(async () => undefined);
  const disconnectServer = vi.fn(async () => undefined);
  const mcpServers: Record<string, McpServerConfig> = {
    linear: (options.config ?? { type: "http", url: "https://mcp.linear.app/mcp", oauth: { scopes: ["read"] } }) as McpServerConfig,
  };
  const rememberServerConfig = vi.fn((name: string, config: McpServerConfig) => { mcpServers[name] = config; });
  const forgetServerConfig = vi.fn();
  const registry = {
    register: vi.fn(() => () => undefined),
    currentGeneration: vi.fn(() => typeof options.generation === "function" ? options.generation() : (options.generation ?? 3)),
    currentNamedGeneration: vi.fn(() => typeof options.namedGeneration === "function" ? options.namedGeneration() : (options.namedGeneration ?? 3)),
  } as unknown as McpRuntimeRegistry;
  const mcpManager = {
    getConnection: vi.fn(() => options.connection),
  } as unknown as McpClientManager;
  const handle: ActiveMcpRuntimeHandle = createMcpRuntimeHandle({
    sessionId: "session-1",
    cwd: "D:/project",
    identityFor: (name) => (name === "linear" ? linearIdentity : undefined),
    mcpServers,
    mcpManager,
    oauthRuntime: new McpOAuthRuntime({ store: {
      get: vi.fn(async () => { options.onCredentialGet?.(); return options.credential; }),
    } as never }),
    registry,
    stageAndActivate,
    disconnectServer,
    connectionSource: () => options.source ?? "global",
    rememberServerConfig,
    forgetServerConfig,
    projectOverridesMcpServers: async () => options.projectOverrides ?? false,
    resolveGlobalServer: options.resolveGlobalServer ?? (async () => options.globalConfig),
  });
  return { handle, mcpServers, stageAndActivate, disconnectServer, rememberServerConfig, forgetServerConfig, registry };
}

describe("createMcpRuntimeHandle", () => {
  it("exposes the identity only for configured HTTP servers", () => {
    const { handle } = createHandle();
    expect(handle.identity("linear")).toEqual(linearIdentity);
    expect(handle.identity("missing")).toBeUndefined();
  });

  it("maps internal connection states onto runtime statuses", () => {
    expect(createHandle({ connection: { status: "connected" } }).handle.getStatus(linearIdentity)).toBe("connected");
    expect(createHandle({ connection: { status: "error" } }).handle.getStatus(linearIdentity)).toBe("error");
    expect(createHandle({ connection: { status: "connecting" } }).handle.getStatus(linearIdentity)).toBe("disconnected");
    expect(createHandle({ connection: undefined }).handle.getStatus(linearIdentity)).toBe("disconnected");
  });

  it("reconnects with the granted generation when a usable OAuth credential exists", async () => {
    const { handle, stageAndActivate, disconnectServer } = createHandle({ credential: usableCredential });

    await handle.synchronize(linearIdentity, 3);

    expect(stageAndActivate).toHaveBeenCalledWith("linear", expect.anything(), expect.any(Function));
    expect(disconnectServer).not.toHaveBeenCalled();
  });

  it("disconnects when the credential store has no usable credential", async () => {
    const { handle, stageAndActivate, disconnectServer } = createHandle({ credential: undefined });

    await handle.synchronize(linearIdentity, 3);

    expect(stageAndActivate).not.toHaveBeenCalled();
    expect(disconnectServer).toHaveBeenCalledWith("linear");
  });

  it("disconnects a legacy OAuth runtime after logout even without an oauth settings marker", async () => {
    const { handle, stageAndActivate, disconnectServer } = createHandle({
      config: {
        type: "http",
        url: "https://mcp.linear.app/mcp",
      },
      credential: undefined,
    });

    await handle.synchronize(linearIdentity, 3);

    expect(stageAndActivate).not.toHaveBeenCalled();
    expect(disconnectServer).toHaveBeenCalledWith("linear");
  });

  it("ignores a superseded generation", async () => {
    const { handle, stageAndActivate, disconnectServer } = createHandle({ credential: usableCredential, generation: 4 });

    await handle.synchronize(linearIdentity, 3);

    expect(stageAndActivate).not.toHaveBeenCalled();
    expect(disconnectServer).not.toHaveBeenCalled();
  });

  it("does not stage after credential loading supersedes its generation", async () => {
    let generation = 3;
    const { handle, stageAndActivate } = createHandle({
      credential: usableCredential,
      generation: () => generation,
      onCredentialGet: () => { generation = 4; },
    });

    await handle.synchronize(linearIdentity, 3);

    expect(stageAndActivate).not.toHaveBeenCalled();
  });

  it("ignores a synchronize for a mismatched endpoint", async () => {
    const { handle, stageAndActivate, disconnectServer } = createHandle({ credential: usableCredential });

    await handle.synchronize({ ...linearIdentity, endpointFingerprint: "other" }, 3);

    expect(stageAndActivate).not.toHaveBeenCalled();
    expect(disconnectServer).not.toHaveBeenCalled();
  });

  it("does not touch static bearer servers", async () => {
    const { handle, stageAndActivate, disconnectServer } = createHandle({
      config: {
        type: "http",
        url: "https://mcp.linear.app/mcp",
        headers: { Authorization: "Bearer static" },
      },
      credential: usableCredential,
    });

    await handle.synchronize(linearIdentity, 3);

    expect(stageAndActivate).not.toHaveBeenCalled();
    expect(disconnectServer).not.toHaveBeenCalled();
  });

  it("disconnects instead of reconnecting a disabled server", async () => {
    const { handle, stageAndActivate, disconnectServer } = createHandle({
      config: {
        type: "http",
        url: "https://mcp.linear.app/mcp",
        enabled: false,
        oauth: { scopes: ["read"] },
      },
      credential: usableCredential,
    });

    await handle.synchronize(linearIdentity, 3);

    expect(stageAndActivate).not.toHaveBeenCalled();
    expect(disconnectServer).toHaveBeenCalledWith("linear");
  });

  it("only exposes a global identity for globally-owned servers", () => {
    expect(createHandle({ source: "global" }).handle.identity("linear")).toEqual(linearIdentity);
    expect(createHandle({ source: "project" }).handle.identity("linear")).toBeUndefined();
    expect(createHandle({ source: "plugin" }).handle.identity("linear")).toBeUndefined();
    expect(createHandle({ source: "unknown" }).handle.identity("linear")).toBeUndefined();
  });
});

describe("createMcpRuntimeHandle.reconcileGlobal", () => {
  const current: McpServerConfig = { type: "http", url: "https://mcp.linear.app/mcp" };

  it("skips a session whose project settings override mcpServers", async () => {
    const { handle, disconnectServer, stageAndActivate } = createHandle({
      source: "project",
      projectOverrides: true,
      globalConfig: current,
    });

    await handle.reconcileGlobal("linear", 3);

    expect(disconnectServer).not.toHaveBeenCalled();
    expect(stageAndActivate).not.toHaveBeenCalled();
  });

  it("leaves a plugin server alone when global settings do not define the name", async () => {
    const { handle, disconnectServer, stageAndActivate } = createHandle({
      source: "plugin",
      globalConfig: undefined,
    });

    await handle.reconcileGlobal("linear", 3);

    expect(disconnectServer).not.toHaveBeenCalled();
    expect(stageAndActivate).not.toHaveBeenCalled();
  });

  it("disconnects and forgets a global server that was deleted", async () => {
    const { handle, disconnectServer, forgetServerConfig, stageAndActivate } = createHandle({
      source: "global",
      globalConfig: undefined,
    });

    await handle.reconcileGlobal("linear", 3);

    expect(disconnectServer).toHaveBeenCalledWith("linear");
    expect(forgetServerConfig).toHaveBeenCalledWith("linear");
    expect(stageAndActivate).not.toHaveBeenCalled();
  });

  it("withdraws the old connection and reconnects a changed address", async () => {
    const next: McpServerConfig = { type: "http", url: "https://mcp.linear.app/v2" };
    const { handle, disconnectServer, stageAndActivate, rememberServerConfig } = createHandle({
      source: "global",
      globalConfig: next,
    });

    await handle.reconcileGlobal("linear", 3);

    expect(disconnectServer).toHaveBeenCalledWith("linear");
    expect(rememberServerConfig).toHaveBeenCalledWith("linear", next);
    expect(stageAndActivate).toHaveBeenCalledWith("linear", next, expect.any(Function));
  });

  it("drops a staged global connection if MCP auth publishes a new definition", async () => {
    const config: McpServerConfig = { type: "http", url: "https://mcp.linear.app/mcp" };
    const { handle, mcpServers, stageAndActivate } = createHandle({ globalConfig: config });
    stageAndActivate.mockImplementationOnce(async (name, _config, isCurrent) => {
      expect(isCurrent()).toBe(true);
      mcpServers[name] = { ...config, headers: { Authorization: "Bearer fixture" } };
      expect(isCurrent()).toBe(false);
    });

    await handle.reconcileGlobal("linear", 3);
    expect(stageAndActivate).toHaveBeenCalledOnce();
  });

  it("disconnects but does not reconnect a disabled server", async () => {
    const disabled: McpServerConfig = {
      type: "http",
      url: "https://mcp.linear.app/mcp",
      enabled: false,
    };
    const { handle, disconnectServer, stageAndActivate, rememberServerConfig } = createHandle({
      source: "global",
      globalConfig: disabled,
    });

    await handle.reconcileGlobal("linear", 3);

    expect(disconnectServer).toHaveBeenCalledWith("linear");
    expect(rememberServerConfig).toHaveBeenCalledWith("linear", disabled);
    expect(stageAndActivate).not.toHaveBeenCalled();
  });

  it("connects a newly added global server the session never had", async () => {
    const added: McpServerConfig = { type: "stdio", command: "npx", args: ["beui"] };
    const { handle, disconnectServer, stageAndActivate, rememberServerConfig } = createHandle({
      source: "unknown",
      globalConfig: added,
    });

    await handle.reconcileGlobal("linear", 3);

    expect(disconnectServer).toHaveBeenCalledWith("linear");
    expect(rememberServerConfig).toHaveBeenCalledWith("linear", added);
    expect(stageAndActivate).toHaveBeenCalledWith("linear", added, expect.any(Function));
  });

  it("aborts when a newer reconcile superseded this generation", async () => {
    const { handle, disconnectServer, stageAndActivate } = createHandle({
      source: "global",
      globalConfig: current,
      namedGeneration: 4,
    });

    await handle.reconcileGlobal("linear", 3);

    expect(disconnectServer).not.toHaveBeenCalled();
    expect(stageAndActivate).not.toHaveBeenCalled();
  });

  it("leaves a plugin server alone when a global server of the same name appears", async () => {
    const { handle, disconnectServer, stageAndActivate, rememberServerConfig } = createHandle({
      source: "plugin",
      globalConfig: current,
    });

    await handle.reconcileGlobal("linear", 3);

    expect(disconnectServer).not.toHaveBeenCalled();
    expect(rememberServerConfig).not.toHaveBeenCalled();
    expect(stageAndActivate).not.toHaveBeenCalled();
  });

  it("leaves a name acquired by a plugin during a global settings read alone", async () => {
    const started = Promise.withResolvers<void>();
    const settings = Promise.withResolvers<McpServerConfig>();
    const options = { source: "unknown" as McpConnectionSource, resolveGlobalServer() {
      started.resolve();
      return settings.promise;
    } };
    const { handle, disconnectServer, stageAndActivate } = createHandle(options);
    const reconcile = handle.reconcileGlobal("linear", 3);
    await started.promise;
    options.source = "plugin";
    settings.resolve(current);
    await reconcile;
    expect(disconnectServer).not.toHaveBeenCalled();
    expect(stageAndActivate).not.toHaveBeenCalled();
  });

  it("leaves an explicit host server alone when a global server of the same name appears", async () => {
    const { handle, disconnectServer, stageAndActivate } = createHandle({
      source: "host",
      globalConfig: current,
    });

    await handle.reconcileGlobal("linear", 3);

    expect(disconnectServer).not.toHaveBeenCalled();
    expect(stageAndActivate).not.toHaveBeenCalled();
  });
});

describe("createMcpRuntimeHandle.synchronize generation guard", () => {
  it("does not stage after a name-keyed reconcile supersedes the OAuth synchronize", async () => {
    let namedGeneration = 3;
    const { handle, stageAndActivate } = createHandle({
      credential: usableCredential,
      generation: 3,
      namedGeneration: () => namedGeneration,
      onCredentialGet: () => { namedGeneration = 4; },
    });

    await handle.synchronize(linearIdentity, 3);

    expect(stageAndActivate).not.toHaveBeenCalled();
  });
});
