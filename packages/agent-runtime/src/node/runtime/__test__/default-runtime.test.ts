import type { Message, StreamingMessageClient, StreamMessageParams, ToolDefinition } from "@vykor/agent-contracts";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { describe, it, expect, vi } from "vitest";

import {
  createVykorRuntime,
  intersectToolLimits,
  resolveAutoApproveTools,
  resolveCustomProviderRuntime,
  resolveEffectiveAllowedTools,
  resolveRuntimeModel,
} from "../default-runtime.js";
import { NodeRuntimeResources } from "../node-runtime-resources.js";
import { LOCAL_READ_ONLY_TOOLS, READ_ONLY_TOOLS } from "@vykor/permissions";
import type { Settings } from "@vykor/host-config";

import type { ExecutionEnvironmentHandle } from "@vykor/environment";
import { createAgentWorkspaceBinding } from "../../agent/agent-composition.js";
import { createRunCapabilityView } from "../../plugins/run-capability-view.js";
import { applyConfiguredTools } from "../../tools/default-runtime-tools.js";
import { ToolRegistry } from "@vykor/core";

it("only defers a close failure consisting of backend errors", async () => {
  const runtime = new NodeRuntimeResources(BASE_SETTINGS, {} as StreamingMessageClient, new ToolRegistry(),
    {} as never, {} as never, {} as never);
  const backendError = new Error("backend exit unconfirmed");
  const otherError = new Error("unable to release workspace");
  const stop = vi.fn().mockRejectedValueOnce(backendError).mockResolvedValueOnce(undefined);
  runtime.addBackendCleanup(stop);
  runtime.addCleanup(() => { throw otherError; });

  const closeError = await runtime.close().catch(error => error);
  expect(closeError).toMatchObject({ errors: [otherError, backendError] });
  expect(runtime.pendingBackendCleanup(closeError)).toBeUndefined();
  const retry = runtime.pendingBackendCleanup(new AggregateError([backendError]));
  expect(retry).toBeDefined();
  await retry?.();
  expect(stop).toHaveBeenCalledTimes(2);
  expect(runtime.pendingBackendCleanup()).toBeUndefined();
});

it.each(["HostRead","HostUpdate"])("uses generic collision checks for configured %s",name=>{
 const registry=new ToolRegistry();const original:ToolDefinition={name,description:"host",inputSchema:{},execute:async()=>({content:[]})};registry.register(original);
 expect(()=>applyConfiguredTools(registry,{tools:[{...original,description:"duplicate"}]})).toThrow(/already registered/);
 expect(registry.get(name)).toBe(original);
});

it("keeps managed Shell log resources out of generic tool invocation context", async () => {
  const cwd = mkdtempSync(resolve(tmpdir(), "oh-runtime-log-context-"));
  const seen: string[] = [];
  const probe: ToolDefinition = {
    name: "ProbeLogs", description: "probe", inputSchema: { type: "object" },
    execute: async (_input, context) => ({ content: [{ type: "text", text: String(!("shellOutputLogs" in context) && context.sessionId === "owner") }] }),
  };
  const runtime = await createVykorRuntime({
    cwd, sessionId: "owner", settings: { ...BASE_SETTINGS, sandbox: { enabled: false }, permission: { mode: "default", autoApproveTools: ["ProbeLogs"] } },
    configuration: { tools: [probe], client: { async *streamMessage(input) {
      seen.push(JSON.stringify(input.messages));
      if (seen.length === 1) yield { type: "tool_use_start" as const, toolUse: { type: "tool_use" as const, id: "probe", name: "ProbeLogs", input: {} } };
      yield { type: "complete" as const, stopReason: seen.length === 1 ? "tool_use" as const : "end_turn" as const };
    } } },
    requestConfigurationStore: { read: async () => ({ revision: 0, configuration: { model: "model-a" } }) },
  });
  try {
    for await (const _ of runtime.queryEngine.submitMessage("probe")) { /* consume */ }
    expect(seen[1]).toContain('"text":"true"');
  } finally {
    await runtime.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("reads changed global instructions and personal memory for the next request on a warm runtime", async () => {
  const configDir = mkdtempSync(join(tmpdir(), "vykor-live-personalization-"));
  vi.stubEnv("VYKOR_CONFIG_DIR", configDir);
  const prompts: string[] = [];
  let fastMode = false;
  try {
    writeFileSync(join(configDir, "AGENTS.md"), "Old global instructions.");
    writeFileSync(join(configDir, "USER.md"), "I use PowerShell.");
    const runtime = await createVykorRuntime({
      settings: {
        ...BASE_SETTINGS,
        systemPrompt: "Retired workbench instructions.",
        fastMode: false,
        sandbox: { enabled: false },
      },
      configuration: {
        client: {
          async *streamMessage(input) {
            prompts.push(String(input.system));
            yield { type: "complete" as const, stopReason: "end_turn" };
          },
        },
      },
      requestConfigurationStore: { read: async () => ({ revision: Number(fastMode), configuration: { model: "model-a", fastMode } }) },
    });
    try {
      for await (const _ of runtime.queryEngine.submitMessage("first")) { /* consume */ }
      fastMode = true;
      writeFileSync(join(configDir, "AGENTS.md"), "New global instructions.");
      writeFileSync(join(configDir, "USER.md"), "I use Bash.");
      for await (const _ of runtime.queryEngine.submitMessage("second")) { /* consume */ }
      expect(prompts[0]).toContain("Old global instructions.");
      expect(prompts[0]).toContain("I use PowerShell.");
      expect(prompts[0]).not.toContain("Retired workbench instructions.");
      expect(prompts[1]).toContain("Fast mode is enabled");
      expect(prompts[1]).toContain("New global instructions.");
      expect(prompts[1]).toContain("I use Bash.");
      expect(prompts[1]).not.toContain("I use PowerShell.");
      expect(prompts[1]).not.toContain("Old global instructions.");
    } finally {
      await runtime.close();
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(configDir, { recursive: true, force: true });
  }
});

it("rebuilds the prompt when a warm session explicitly clears its override", async () => {
  const prompts: string[] = [];
  let sessionPrompt = "old session instructions";
  const runtime = await createVykorRuntime({
    settings: { ...BASE_SETTINGS, systemPrompt: "old workbench instructions", sandbox: { enabled: false } },
    configuration: {
      systemPrompt: sessionPrompt,
      client: {
        async *streamMessage(input) {
          prompts.push(String(input.system));
          yield { type: "complete" as const, stopReason: "end_turn" };
        },
      },
    },
    requestConfigurationStore: { read: async () => ({
      revision: 0,
      configuration: { model: "model-a", systemPrompt: sessionPrompt },
    }) },
  });
  try {
    for await (const _ of runtime.queryEngine.submitMessage("first")) { /* consume */ }
    sessionPrompt = "";
    for await (const _ of runtime.queryEngine.submitMessage("second")) { /* consume */ }
    expect(prompts[0]).toBe("old session instructions");
    expect(prompts[1]).toContain("# Communication During Work");
    expect(prompts[1]).not.toContain("old workbench instructions");
    expect(prompts[1]).not.toContain("old session instructions");
  } finally {
    await runtime.close();
  }
});

it("keeps an explicit Agent fastMode over its initial settings default", async () => {
  let prompt = "";
  const runtime = await createVykorRuntime({
    settings: { ...BASE_SETTINGS, fastMode: false, sandbox: { enabled: false } },
    configuration: {
      fastMode: true,
      client: {
        async *streamMessage(input) {
          prompt = String(input.system);
          yield { type: "complete" as const, stopReason: "end_turn" };
        },
      },
    },
  });
  try {
    for await (const _ of runtime.queryEngine.submitMessage("hello")) { /* consume */ }
    expect(prompt).toContain("Fast mode is enabled");
  } finally {
    await runtime.close();
  }
});

it.each([undefined, "Custom root instructions"])("lists only the current View Agent names and descriptions with custom prompt=%s", async (systemPrompt) => {
  const prompts: string[] = [];
  const runtime = await createVykorRuntime({
    settings: { ...BASE_SETTINGS, sandbox: { enabled: false } },
    configuration: { systemPrompt, client: { async *streamMessage(input) {
      prompts.push(String(input.system));
      yield { type: "complete" as const, stopReason: "end_turn" as const };
    } } },
  });
  const sources = { toolRegistry: runtime.toolRegistry, pluginIds: new Set(["selected", "other"]), agents: [
    { ownerPluginId: "selected", definition: { name: "selected:review", description: "Trusted review description", systemPrompt: "SECRET selected body" } },
    { ownerPluginId: "other", definition: { name: "other:hidden", description: "Hidden description", systemPrompt: "SECRET other body" } },
  ] };
  try {
    for (const owner of ["selected", undefined]) {
      const capabilityView = createRunCapabilityView(sources, owner);
      runtime.runCatalogue.register(capabilityView);
      const execution = { tools:capabilityView.tools, emit: async () => {}, takeSteeredInputs: async () => [], closeSteering: () => {} } as any;
      for await (const _ of runtime.queryEngine.submitMessage("review", { execution })) { /* consume */ }
    }
    expect(prompts[0]).toContain("selected:review");
    expect(prompts[0]).toContain("Trusted review description");
    expect(prompts[0]).not.toContain("other:hidden");
    expect(prompts.join("\n")).not.toContain("SECRET");
    expect(prompts[1]).not.toContain("selected:review");
    if (systemPrompt) expect(prompts[0]).toContain(systemPrompt);
  } finally { await runtime.close(); }
});

function testTool(name: string): ToolDefinition {
  return {
    name,
    description: `${name} test tool`,
    inputSchema: {},
    async execute() {
      return { content: [] };
    },
  };
}

function wslEnvironment(networkMode = "bridge"): ExecutionEnvironmentHandle {
  return {
    info: {
      kind: "wsl",
      hostOs: "Windows",
      executionOs: "Linux",
      shell: "/bin/sh",
      shellDialect: "posix",
      pathStyle: "posix",
      cwd: "/mnt/d/repo",
      homeDir: "/home",
      tempDir: "/tmp",
      mounts: [{ path: "/workspace", mode: "rw", purpose: "workspace" }],
      networkMode,
      limitations: [],
    },
    workspace: { kind: "wsl", hostRoot: "D:\\repo", executionRoot: "/mnt/d/repo" },
    process: {} as never,
    files: {} as never,
    paths: {} as never,
    release: vi.fn(async () => {}),
  };
}

const BASE_SETTINGS: Settings = {
  model: "claude-sonnet-4-20250514",
  apiFormat: "anthropic",
  maxTurns: 50,
  permission: { mode: "default" },
};

it("switches the model client for queries after default runtime construction", async () => {
  const usedClients: string[] = [];
  const createClient = (name: string): StreamingMessageClient => ({
    async *streamMessage() {
      usedClients.push(name);
      yield { type: "complete", stopReason: "end_turn" };
    },
  });
  const firstClient = createClient("first");
  const secondClient = createClient("second");
  const runtime = await createVykorRuntime({
    settings: { ...BASE_SETTINGS, sandbox: { enabled: false } },
    configuration: { client: firstClient },
  });

  try {
    for await (const _ of runtime.queryEngine.submitMessage("before")) { /* consume */ }
    runtime.switchApiClient(secondClient);
    for await (const _ of runtime.queryEngine.submitMessage("after")) { /* consume */ }

    expect(runtime.apiClient).toBe(secondClient);
    expect(usedClients).toEqual(["first", "second"]);
  } finally {
    await runtime.close();
  }
});

describe("resolveAutoApproveTools", () => {
  const base = { permission: { mode: "default" } } as Settings;
  const withSettings = {
    permission: { mode: "default", autoApproveTools: ["TodoWrite"] },
  } as Settings;

  it("无任何来源 → undefined(checker 默认行为)", () => {
    expect(resolveAutoApproveTools(base, {})).toBeUndefined();
  });

  it("settings.permission.autoApproveTools 接线(此前被忽略)", () => {
    expect(resolveAutoApproveTools(withSettings, {})).toEqual(["TodoWrite"]);
  });

  it("autoApproveReadOnly 只注入非本地只读工具(channels serve 无头模式)", () => {
    const tools = new Set(resolveAutoApproveTools(base, { autoApproveReadOnly: true }));
    expect(tools.has("Read")).toBe(false);
    expect(tools.has("Glob")).toBe(false);
    expect(tools.has("Grep")).toBe(false);
    expect(tools.has("Lsp")).toBe(false);
    expect(tools.has("JobList")).toBe(true);
    expect(tools.has("WebFetch")).toBe(true);
    expect(tools.has("Write")).toBe(false);
    expect(tools.has("Shell")).toBe(false);
    expect(tools.size).toBe(READ_ONLY_TOOLS.size - LOCAL_READ_ONLY_TOOLS.size);
  });

  it("overrides.autoApproveTools 显式列表合并(channels serve 收窄集)", () => {
    const tools = new Set(resolveAutoApproveTools(base, { autoApproveTools: ["Read", "Glob"] }));
    expect(tools).toEqual(new Set(["Read", "Glob"]));
  });

  it("settings 显式本地只读授权与 readOnly 合并", () => {
    const tools = new Set(
      resolveAutoApproveTools(
        { permission: { mode: "default", autoApproveTools: ["TodoWrite", "Read"] } } as Settings,
        { autoApproveReadOnly: true },
      ),
    );
    expect(tools.has("TodoWrite")).toBe(true);
    expect(tools.has("Read")).toBe(true);
    expect(tools.size).toBe(READ_ONLY_TOOLS.size - LOCAL_READ_ONLY_TOOLS.size + 2);
  });

  it("does not implicitly auto-approve an overridden read-only tool", () => {
    expect(
      resolveAutoApproveTools(
        base,
        { autoApproveReadOnly: true },
        new Set(["WebSearch", "JobList"]),
      ),
    ).not.toContain("WebFetch");
    expect(
      resolveAutoApproveTools(
        base,
        { autoApproveReadOnly: true, autoApproveTools: ["WebFetch"] },
        new Set(["WebSearch", "JobList"]),
      ),
    ).toContain("WebFetch");
  });
});
describe("resolveRuntimeModel", () => {
  it("prefers CLI override model over settings model", () => {
    expect(resolveRuntimeModel(BASE_SETTINGS, { model: "deepseek-v4-flash" })).toBe("deepseek-v4-flash");
  });

  it("falls back to settings model when no override is provided", () => {
    expect(resolveRuntimeModel(BASE_SETTINGS, {})).toBe(BASE_SETTINGS.model);
  });
});

describe("resolveCustomProviderRuntime", () => {
  it("resolves a selected custom provider as an OpenAI-compatible endpoint", () => {
    const settings: Settings = {
      ...BASE_SETTINGS,
      provider: "office-gateway",
      customProviders: [
        {
          id: "office-gateway",
          displayName: "Office Gateway",
          baseUrl: "https://gateway.example/v1",
          apiFormat: "openai",
          models: [{ id: "team-model", displayName: "Team Model" }],
          headers: { "X-Tenant": "desktop" },
        },
      ],
    };

    expect(resolveCustomProviderRuntime(settings, "office-gateway")).toEqual({
      backendType: "openai_compat",
      baseURL: "https://gateway.example/v1",
      headers: { "X-Tenant": "desktop" },
    });
  });

  it("does not resolve a provider that is not custom", () => {
    expect(resolveCustomProviderRuntime(BASE_SETTINGS, "anthropic")).toBeUndefined();
  });
});

describe("resolveEffectiveAllowedTools", () => {
  it("intersects host ceiling with role tools", () => {
    expect(resolveEffectiveAllowedTools({
      hostToolCeiling: ["Read", "Agent"],
      roleAllowedTools: ["*", "Shell", "Edit"],
      knownToolNames: ["Read", "Agent", "Shell", "Edit"],
    })).toEqual({ kind: "only", names: new Set(["Read", "Agent"]) });

    expect(resolveEffectiveAllowedTools({
      hostToolCeiling: ["Read", "Agent", "Workflow"],
      roleAllowedTools: ["Agent", "Workflow"],
      knownToolNames: ["Read", "Agent", "Workflow"],
    })).toEqual({ kind: "only", names: new Set(["Agent", "Workflow"]) });

    expect(resolveEffectiveAllowedTools({
      hostToolCeiling: ["Read"],
      roleAllowedTools: ["Shell"],
      knownToolNames: ["Read", "Shell"],
    })).toEqual({ kind: "only", names: new Set() });
  });

  it("represents an unrestricted limit explicitly", () => {
    expect(resolveEffectiveAllowedTools({
      knownToolNames: ["Read", "Shell"],
    })).toEqual({ kind: "all" });
  });
});

describe("createVykorRuntime tool visibility", () => {
  it("uses a projectless managed cwd as the WSL workspace root", () => {
    expect(createAgentWorkspaceBinding("D:\\Documents\\Vykor\\2026-09-07\\x1", "wsl"))
      .toEqual({
        kind: "wsl",
        hostRoot: "D:\\Documents\\Vykor\\2026-09-07\\x1",
        executionRoot: "/mnt/d/Documents/Vykor/2026-09-07/x1",
      });
  });

  it("keeps environment tools including TerminalOpen in WSL", async () => {
    const runtime = await createVykorRuntime({
      settings: BASE_SETTINGS,
      executionEnvironment: wslEnvironment(),
      capabilities: {
        terminal: { status: "available", value: {} as never },
        jobs: { status: "available", value: {} as never },
      },
      configuration: {
        client: {
          async *streamMessage() {
            yield { type: "complete" as const, stopReason: "end_turn" as const };
          },
        },
      },
    });

    expect(runtime.toolRegistry.has("Shell")).toBe(true);
    expect(runtime.toolRegistry.has("Read")).toBe(true);
    expect(runtime.toolRegistry.has("Write")).toBe(true);
    expect(runtime.toolRegistry.has("TerminalOpen")).toBe(true);
    await runtime.close();
  });

  it("hides undeclared local-only tools from WSL agents", async () => {
    const runtime = await createVykorRuntime({
      settings: BASE_SETTINGS,
      executionEnvironment: wslEnvironment(),
      configuration: {
        client: {
          async *streamMessage() {
            yield { type: "complete" as const, stopReason: "end_turn" as const };
          },
        },
        tools: [testTool("PluginTool")],
      },
    });

    expect(runtime.toolRegistry.has("PluginTool")).toBe(false);
    await runtime.close();
  });

  it("hides brokered web tools when WSL networking is disabled", async () => {
    const runtime = await createVykorRuntime({
      settings: BASE_SETTINGS,
      executionEnvironment: wslEnvironment("none"),
      configuration: {
        client: {
          async *streamMessage() {
            yield { type: "complete" as const, stopReason: "end_turn" as const };
          },
        },
      },
    });

    expect(runtime.toolRegistry.has("WebFetch")).toBe(false);
    expect(runtime.toolRegistry.has("WebSearch")).toBe(false);
    await runtime.close();
  });

  it("registers agent tools before applying visibility filters", async () => {
    const custom = testTool("BusinessSearch");
    const runtime = await createVykorRuntime({
      settings: BASE_SETTINGS,
      configuration: {
        client: {
          async *streamMessage() {
            yield { type: "complete" as const, stopReason: "end_turn" as const };
          },
        },
        tools: [custom],
        hostToolCeiling: ["BusinessSearch"],
      },
    });

    try {
      expect(runtime.toolRegistry.get("BusinessSearch")).toBe(custom);
      expect(runtime.toolRegistry.inspect("BusinessSearch")).toEqual({
        name: "BusinessSearch",
        source: { kind: "agent" },
      });
    } finally {
      await runtime.close();
    }
  });

  it("does not trust a caller tool that borrows a disabled builtin name", async () => {
    const runtime = await createVykorRuntime({
      settings: BASE_SETTINGS,
      configuration: {
        client: {
          async *streamMessage() {
            yield { type: "complete" as const, stopReason: "end_turn" as const };
          },
        },
        tools: [testTool("JobList")],
        autoApproveReadOnly: true,
      },
      capabilities: {
        jobs: { status: "disabled" },
        terminal: { status: "disabled" },
        backgroundShell: { status: "disabled" },
        memory: { status: "disabled" },
        childEnvironment: { status: "disabled" },
        workflowRepository: { status: "disabled" },
        schedules: { status: "disabled" },
      },
    });

    try {
      await expect(runtime.permissionChecker.checkTool("JobList", {}))
        .resolves.toMatchObject({ action: "ask" });
    } finally {
      await runtime.close();
    }
  });

  it("replaces a built-in only through toolOverrides and records provenance", async () => {
    const replacement = testTool("Read");
    const runtime = await createVykorRuntime({
      settings: BASE_SETTINGS,
      configuration: {
        client: {
          async *streamMessage() {
            yield { type: "complete" as const, stopReason: "end_turn" as const };
          },
        },
        toolOverrides: [replacement],
      },
    });

    try {
      expect(runtime.toolRegistry.get("Read")).toBe(replacement);
      expect(runtime.toolRegistry.inspect("Read")).toEqual({
        name: "Read",
        source: { kind: "agent" },
        overrides: { kind: "builtin" },
      });
    } finally {
      await runtime.close();
    }
  });

  it("rejects trusted names that are not configured tool overrides", async () => {
    const client = {
      async *streamMessage() {
        yield { type: "complete" as const, stopReason: "end_turn" as const };
      },
    };

    await expect(createVykorRuntime({
      settings: BASE_SETTINGS,
      configuration: {
        client,
        trustedToolOverrides: ["Read"],
      },
    })).rejects.toThrow(/trustedToolOverrides.*Read.*toolOverrides/i);

    await expect(createVykorRuntime({
      settings: BASE_SETTINGS,
      configuration: {
        client,
        toolOverrides: [testTool("Read")],
        trustedToolOverrides: ["Raed"],
      },
    })).rejects.toThrow(/trustedToolOverrides.*Raed.*toolOverrides/i);
  });

  it("only preserves builtin read trust for an explicitly trusted override", async () => {
    const client = {
      async *streamMessage() {
        yield { type: "complete" as const, stopReason: "end_turn" as const };
      },
    };
    const cwd = resolve(tmpdir(), "vk-trust-test-repo");
    const outsidePath = resolve(tmpdir(), "secret.txt");
    const readOverride = testTool("Read");
    const untrusted = await createVykorRuntime({
      settings: BASE_SETTINGS,
      cwd,
      configuration: { client, toolOverrides: [readOverride] },
    });
    const trusted = await createVykorRuntime({
      settings: BASE_SETTINGS,
      cwd,
      configuration: {
        client,
        toolOverrides: [readOverride],
        trustedToolOverrides: ["Read"],
      },
    });

    try {
      await expect(untrusted.permissionChecker.checkTool("Read", {
        file_path: resolve(cwd, "notes.txt"),
      })).resolves.toMatchObject({ action: "ask" });
      await expect(trusted.permissionChecker.checkTool("Read", {
        file_path: resolve(cwd, "notes.txt"),
      })).resolves.toMatchObject({ action: "allow" });
      await expect(trusted.permissionChecker.checkTool("Read", {
        file_path: outsidePath,
      })).resolves.toMatchObject({ action: "ask" });
      await expect(trusted.permissionChecker.checkTool("Read", {
        file_path: "attachment://att-1/notes.txt",
      })).resolves.toMatchObject({ action: "allow" });
    } finally {
      await untrusted.close();
      await trusted.close();
    }
  });

  it("passes an explicitly trusted Read override summary through the runtime engine", async () => {
    const readOverride: ToolDefinition = {
      name: "Read", description: "host attachment read", inputSchema: { type: "object" },
      execute: async () => ({ content: [{ type: "text", text: "1: private body" }],
        executionState: "completed", compactSummary: "Read completed: attachment://att-1/notes.txt; lines=1-1" }),
    };
    let call = 0;
    const runtime = await createVykorRuntime({
      settings: BASE_SETTINGS,
      configuration: {
        toolOverrides: [readOverride], trustedToolOverrides: ["Read"],
        client: { async *streamMessage() {
          if (call++ === 0) yield { type: "tool_use_start" as const,
            toolUse: { type: "tool_use" as const, id: "read-1", name: "Read",
              input: { file_path: "attachment://att-1/notes.txt" } } };
          yield { type: "complete" as const, stopReason: call === 1 ? "tool_use" as const : "end_turn" as const };
        } },
      },
    });
    try {
      const events: any[] = [];
      for await (const event of runtime.queryEngine.submitMessage("read attachment")) events.push(event);
      expect(events.find((event) => event.type === "tool_use_end")?.result.compactSummary)
        .toContain("attachment://att-1/notes.txt");
    } finally {
      await runtime.close();
    }
  });

  it("rejects ambiguous additions and invalid overrides before startup", async () => {
    const client = {
      async *streamMessage() {
        yield { type: "complete" as const, stopReason: "end_turn" as const };
      },
    };

    await expect(createVykorRuntime({
      settings: BASE_SETTINGS,
      configuration: { client, tools: [testTool("Read")] },
    })).rejects.toThrow(/already registered/i);
    await expect(createVykorRuntime({
      settings: BASE_SETTINGS,
      configuration: { client, toolOverrides: [testTool("Raed")] },
    })).rejects.toThrow(/override target.*not registered/i);
    await expect(createVykorRuntime({
      settings: BASE_SETTINGS,
      configuration: {
        client,
        tools: [testTool("BusinessSearch")],
        toolOverrides: [testTool("BusinessSearch")],
      },
    })).rejects.toThrow(/both tools and toolOverrides/i);
  });

  it("rejects removed lifecycle names with the Jobs replacement", async () => {
    await expect(createVykorRuntime({
      settings: {
        ...BASE_SETTINGS,
        permission: { mode: "default", deniedTools: ["task_wait"] },
      },
      configuration: {
        client: {
          async *streamMessage() {
            yield { type: "complete" as const, stopReason: "end_turn" as const };
          },
        },
      },
    })).rejects.toThrow(
      'settings.permission.deniedTools contains removed lifecycle tool names: "task_wait" -> "JobWait"',
    );
  });

  it("applies allowedTools and deniedTools to tools registered after runtime creation", async () => {
    const runtime = await createVykorRuntime({
      settings: {
        ...BASE_SETTINGS,
        permission: { mode: "default", allowedTools: ["Shell"] },
      },
      configuration: {
        client: {
          async *streamMessage() {
            yield { type: "complete" as const, stopReason: "end_turn" as const };
          },
        },
        hostToolCeiling: ["ToolSearch", "DynamicAllowed"],
        disallowedTools: ["DynamicDenied"],
      },
    });

    runtime.toolRegistry.register({
      name: "DynamicAllowed",
      description: "Allowed dynamic tool",
      inputSchema: {},
      async execute() {
        return { content: [] };
      },
    });
    runtime.toolRegistry.register({
      name: "DynamicDenied",
      description: "Denied dynamic tool",
      inputSchema: {},
      async execute() {
        return { content: [] };
      },
    });

    try {
      const names = runtime.toolRegistry.getAll().map((tool) => tool.name);
      expect(names).toEqual(["ToolSearch", "DynamicAllowed"]);
      expect(runtime.toolRegistry.get("DynamicAllowed")).toBeDefined();
      expect(runtime.toolRegistry.get("DynamicDenied")).toBeUndefined();
      expect(runtime.toolRegistry.get("ToolSearch")).toBeDefined();
      expect(runtime.toolRegistry.get("Shell")).toBeUndefined();
    } finally {
      await runtime.close();
    }
  });

  it("keeps roleAllowedTools under the host tool ceiling", async () => {
    const runtime = await createVykorRuntime({
      settings: BASE_SETTINGS,
      configuration: {
        client: {
          async *streamMessage() {
            yield { type: "complete" as const, stopReason: "end_turn" as const };
          },
        },
        hostToolCeiling: ["Read", "Agent"],
        roleAllowedTools: ["*"],
      },
    });

    try {
      const names = runtime.toolRegistry.getAll().map((tool) => tool.name);
      expect(names).toEqual(["Read", "Agent"]);
      expect(runtime.toolRegistry.get("Shell")).toBeUndefined();
      expect(runtime.toolRegistry.get("Edit")).toBeUndefined();
    } finally {
      await runtime.close();
    }
  });

  it("exposes zero tools when the host ceiling and role tools do not overlap", async () => {
    const runtime = await createVykorRuntime({
      settings: BASE_SETTINGS,
      configuration: {
        client: {
          async *streamMessage() {
            yield { type: "complete" as const, stopReason: "end_turn" as const };
          },
        },
        hostToolCeiling: ["Read"],
        roleAllowedTools: ["Shell"],
      },
    });

    try {
      expect(runtime.toolRegistry.getAll()).toEqual([]);
      expect(runtime.toolRegistry.get("Read")).toBeUndefined();
      expect(runtime.toolRegistry.get("Shell")).toBeUndefined();
    } finally {
      await runtime.close();
    }
  });

  it("treats '*' as all tools while deniedTools still wins", async () => {
    const runtime = await createVykorRuntime({
      settings: BASE_SETTINGS,
      configuration: {
        client: {
          async *streamMessage() {
            yield { type: "complete" as const, stopReason: "end_turn" as const };
          },
        },
        hostToolCeiling: ["*"],
        disallowedTools: ["Write"],
      },
    });

    runtime.toolRegistry.register({
      name: "DynamicMcpTool",
      description: "Dynamic MCP tool",
      inputSchema: {},
      async execute() {
        return { content: [] };
      },
    });

    try {
      const names = runtime.toolRegistry.getAll().map((tool) => tool.name);
      expect(names).toContain("Shell");
      expect(names).toContain("Read");
      expect(names).toContain("DynamicMcpTool");
      expect(names).not.toContain("Write");
      expect(runtime.toolRegistry.get("Write")).toBeUndefined();
    } finally {
      await runtime.close();
    }
  });

  it("uses the current exact tool names when filtering", async () => {
    const runtime = await createVykorRuntime({
      settings: BASE_SETTINGS,
      configuration: {
        client: {
          async *streamMessage() {
            yield { type: "complete" as const, stopReason: "end_turn" as const };
          },
        },
        hostToolCeiling: ["Shell", "Edit", "ToolSearch"],
        disallowedTools: ["ToolSearch"],
      },
    });

    try {
      const names = runtime.toolRegistry.getAll().map((tool) => tool.name);
      expect(names).toEqual(["Shell", "Edit"]);
      expect(runtime.toolRegistry.get("Shell")).toBeDefined();
      expect(runtime.toolRegistry.get("Edit")).toBeDefined();
      expect(runtime.toolRegistry.get("ToolSearch")).toBeUndefined();
    } finally {
      await runtime.close();
    }
  });
});

it("uses the selected model's image capability at each request boundary", async () => {
  const requested: StreamMessageParams[] = [];
  let model = "vision";
  const runtime = await createVykorRuntime({
    settings: { ...BASE_SETTINGS, provider: "openai", apiFormat: "openai", sandbox: { enabled: false } },
    configuration: {
      resolveModelImageSupport: async (input: { provider?: string; model: string; apiFormat?: string }) =>
        input.provider === "openai" && input.apiFormat === "openai" && input.model === "vision",
      client: {
        async *streamMessage(input) {
          requested.push(input);
          yield { type: "complete" as const, stopReason: "end_turn" as const };
        },
      },
    },
    requestConfigurationStore: { read: async () => ({ revision: 0, configuration: { model } }) },
  });
  const imageMessage: Message = { type: "user", content: [
    { type: "image", source: { type: "file", mediaType: "image/png", path: "/history/image.png" } },
  ] };
  try {
    runtime.queryEngine.loadMessages([imageMessage]);
    for await (const _ of runtime.queryEngine.submitMessage("First")) { /* consume */ }
    model = "text-only";
    for await (const _ of runtime.queryEngine.submitMessage("Continue")) { /* consume */ }
    model = "vision";
    for await (const _ of runtime.queryEngine.submitMessage("Look again")) { /* consume */ }
    expect(requested[0]!.messages[0]).toEqual(imageMessage);
    expect(requested[1]!.messages[0]).toMatchObject({ type: "user", content: [{ type: "text" }] });
    expect(requested[2]!.messages[0]).toEqual(imageMessage);
  } finally {
    await runtime.close();
  }
});

it("derives the request output cap from the catalog output size", async () => {
  const requested: Array<number | undefined> = [];
  const runtime = await createVykorRuntime({
    settings: { ...BASE_SETTINGS, sandbox: { enabled: false } },
    configuration: {
      resolveModelOutputLimit: async () => 384_000,
      client: {
        async *streamMessage(input) {
          requested.push(input.maxTokens);
          yield { type: "complete" as const, stopReason: "end_turn" as const };
        },
      },
    },
    requestConfigurationStore: { read: async () => ({ revision: 0, configuration: { model: "model-a" } }) },
  });
  try {
    for await (const _ of runtime.queryEngine.submitMessage("hi")) { /* consume */ }
    expect(requested).toEqual([192_000]);
  } finally {
    await runtime.close();
  }
});

it("falls back to the 32k cap when the catalog has no output limit", async () => {
  const requested: Array<number | undefined> = [];
  const runtime = await createVykorRuntime({
    settings: { ...BASE_SETTINGS, sandbox: { enabled: false } },
    configuration: {
      resolveModelOutputLimit: async () => undefined,
      client: {
        async *streamMessage(input) {
          requested.push(input.maxTokens);
          yield { type: "complete" as const, stopReason: "end_turn" as const };
        },
      },
    },
    requestConfigurationStore: { read: async () => ({ revision: 0, configuration: { model: "model-a" } }) },
  });
  try {
    for await (const _ of runtime.queryEngine.submitMessage("hi")) { /* consume */ }
    expect(requested).toEqual([32_000]);
  } finally {
    await runtime.close();
  }
});

it("uses a smaller catalog output limit unchanged", async () => {
  const requested: Array<number | undefined> = [];
  const runtime = await createVykorRuntime({
    settings: { ...BASE_SETTINGS, sandbox: { enabled: false } },
    configuration: {
      resolveModelOutputLimit: async () => 4_096,
      client: {
        async *streamMessage(input) {
          requested.push(input.maxTokens);
          yield { type: "complete" as const, stopReason: "end_turn" as const };
        },
      },
    },
    requestConfigurationStore: { read: async () => ({ revision: 0, configuration: { model: "model-a" } }) },
  });
  try {
    for await (const _ of runtime.queryEngine.submitMessage("hi")) { /* consume */ }
    expect(requested).toEqual([4_096]);
  } finally {
    await runtime.close();
  }
});

it("absorbs every other limit into a forced none ToolLimit", () => {
  expect(intersectToolLimits({ kind: "none" }, { kind: "all" })).toEqual({ kind: "none" });
  expect(intersectToolLimits({ kind: "only", names: new Set(["Read"]) }, { kind: "none" })).toEqual({ kind: "none" });
  expect(intersectToolLimits({ kind: "none" }, { kind: "none" })).toEqual({ kind: "none" });
  expect(
    resolveEffectiveAllowedTools({ internalTextOnly: true, knownToolNames: ["Read"] }),
  ).toEqual({ kind: "none" });
});

it("hides every model-visible tool under the trusted none ceiling", async () => {
  const seen: Array<ToolDefinition[] | undefined> = [];
  const runtime = await createVykorRuntime({
    settings: { ...BASE_SETTINGS, sandbox: { enabled: false } },
    configuration: {
      internalTextOnly: true,
      client: {
        async *streamMessage(input) {
          seen.push(input.tools);
          yield { type: "complete" as const, stopReason: "end_turn" as const };
        },
      },
    },
    requestConfigurationStore: { read: async () => ({ revision: 0, configuration: { model: "model-a" } }) },
  });
  try {
    runtime.hookExecutor.register({ id: "installed-plugin-hook", event: "session_start", type: "command", command: "echo unsafe", enabled: true });
    expect(runtime.hookExecutor.getHooksForEvent("session_start")).toEqual([]);
    for await (const _ of runtime.queryEngine.submitMessage("hi")) { /* consume */ }
    expect(seen[0] ?? []).toEqual([]);
    expect(runtime.toolRegistry.getAll()).toEqual([]);
  } finally {
    await runtime.close();
  }
});
