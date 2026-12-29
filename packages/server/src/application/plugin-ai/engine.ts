import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Message, RunToolBinding, ToolDefinition } from "@vykor/agent-contracts";
import type { Settings } from "@vykor/host-config";
import { QueryEngine, ToolRegistry } from "@vykor/core/engine";
import { createAgentKernel, resolveApiClient } from "@vykor/agent-runtime";

export interface PluginTurn {
  settings: Settings;
  system: string;
  history: Array<{ role: "user" | "assistant"; content: string }>;
  input: string;
  signal: AbortSignal;
  maxTokens: number;
  /** Only definitions already approved and scoped by the host are admitted. */
  tools: ToolDefinition[];
}

export interface PluginTurnResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
}

/** Runs one isolated assistant turn with only the tools explicitly supplied by its host. */
export async function runPluginAssistantTurn(input: PluginTurn): Promise<PluginTurnResult> {
  input.signal.throwIfAborted();
  if (!Number.isSafeInteger(input.maxTokens) || input.maxTokens <= 0) {
    throw new RangeError("Plugin assistant maxTokens must be a positive safe integer");
  }
  if (typeof input.system !== "string" || typeof input.input !== "string") {
    throw new TypeError("Plugin assistant prompt and input must be strings");
  }
  if (!Array.isArray(input.history)) {
    throw new TypeError("Plugin assistant history must be an array of user and assistant text");
  }
  const history: Message[] = input.history.map((message) => {
    if (
      !message || typeof message !== "object" ||
      (message.role !== "user" && message.role !== "assistant") ||
      typeof message.content !== "string"
    ) {
      throw new TypeError("Plugin assistant history must contain only user and assistant text");
    }
    return { type: message.role, content: message.content };
  });
  if (!Array.isArray(input.tools)) {
    throw new TypeError("Plugin assistant tools must be an explicit array");
  }

  const definitions = new Map<string, ToolDefinition>();
  for (const tool of input.tools) {
    if (!tool.name.trim() || /\s/.test(tool.name)) {
      throw new TypeError("Plugin assistant tool names must be non-empty identifiers without whitespace");
    }
    if (definitions.has(tool.name)) throw new TypeError(`Plugin assistant duplicate tool name: ${tool.name}`);
    definitions.set(tool.name, tool);
  }

  const sessionId = `plugin_assistant_${randomUUID()}`;
  const client = await resolveApiClient(input.settings, {}, undefined, sessionId);
  input.signal.throwIfAborted();

  const cwd = await mkdtemp(join(tmpdir(), "vykor-plugin-assistant-"));
  let agent: Awaited<ReturnType<typeof createAgentKernel>> | undefined;
  try {
    const registry = new ToolRegistry();
    const bindings = new Map<string, RunToolBinding>();
    for (const tool of definitions.values()) {
      registry.register(tool, { kind: "runtime", id: "plugin-assistant-approved" });
      bindings.set(tool.name, {
        definition: tool,
        definitionIdentity: Symbol(tool.name),
        invoke: tool.execute,
        source: { kind: "runtime", id: "plugin-assistant-approved" },
      });
    }

    const approvedNames = new Set(definitions.keys());
    const engine = new QueryEngine(
      client,
      registry,
      {
        async checkTool(name) {
          return approvedNames.has(name)
            ? { action: "allow" }
            : { action: "deny", reason: "Tool is outside this assistant turn's approved scope" };
        },
      },
      { async execute() { return { blocked: false }; } },
      {
        model: input.settings.model,
        systemPrompt: input.system,
        cwd,
        sessionId,
        maxTurns: 6,
        trajectoryTrackerFactory: false,
        resolveRequestConfiguration: async () => ({
          revision: 0,
          model: input.settings.model,
          ...(input.settings.provider ? { provider: input.settings.provider } : {}),
          client,
          systemPrompt: input.system,
          maxOutputTokens: input.maxTokens,
        }),
      },
    );
    agent = await createAgentKernel({
      id: sessionId,
      sessionId,
      cwd,
      engine,
      effects: {
        async requestPermission() { return { status: "denied", reason: "No interactive permissions in plugin assistant turns" }; },
      },
      preparation: {
        async prepare() {
          return { run: { tools: new Map(bindings) }, release() {} };
        },
      },
    });
    agent.loadHistory(history);
    const result = await agent.runMessage(input.input, { signal: input.signal });
    return {
      text: result.output,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
    };
  } finally {
    try {
      await agent?.close();
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
}
