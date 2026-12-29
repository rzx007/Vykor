import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "@vykor/host-config";
import type { StreamMessageParams, StreamingMessageClient, ToolDefinition } from "@vykor/agent-contracts";

const { resolveApiClient } = vi.hoisted(() => ({ resolveApiClient: vi.fn() }));
vi.mock("@vykor/agent-runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("@vykor/agent-runtime")>(),
  resolveApiClient,
}));

import { runPluginAssistantTurn } from "../engine.js";

afterEach(() => {
  resolveApiClient.mockReset();
});

function turn(overrides: Partial<Parameters<typeof runPluginAssistantTurn>[0]> = {}) {
  return {
    settings: { model: "fixture-model", provider: "fixture-provider" } as Settings,
    system: "Only use the supplied read capability.",
    history: [
      { role: "user" as const, content: "Earlier question" },
      { role: "assistant" as const, content: "Earlier answer" },
    ],
    input: "Read the requested item.",
    signal: new AbortController().signal,
    maxTokens: 128,
    tools: [],
    ...overrides,
  };
}

function respondingClient(script: (params: StreamMessageParams, request: number) => AsyncIterable<unknown>): StreamingMessageClient {
  let request = 0;
  return {
    async *streamMessage(params) {
      yield* script(params, request++);
    },
  };
}

describe("runPluginAssistantTurn", () => {
  it("uses the configured model, exact system prompt and caller history for a tool-free turn", async () => {
    let request: StreamMessageParams | undefined;
    const client = respondingClient(async function* (params) {
      request = params;
      yield { type: "text_delta", delta: "A concise answer." };
      yield { type: "usage", usage: { inputTokens: 23, outputTokens: 5 } };
      yield { type: "complete", stopReason: "end_turn" };
    });
    resolveApiClient.mockResolvedValue(client);
    const input = turn();

    await expect(runPluginAssistantTurn(input)).resolves.toEqual({
      text: "A concise answer.",
      inputTokens: 23,
      outputTokens: 5,
    });
    expect(resolveApiClient).toHaveBeenCalledWith(
      input.settings,
      {},
      undefined,
      expect.any(String),
    );
    expect(request).toMatchObject({
      model: "fixture-model",
      system: input.system,
      maxTokens: input.maxTokens,
      messages: [
        { type: "user", content: "Earlier question" },
        { type: "assistant", content: "Earlier answer" },
        { type: "user", content: "Read the requested item." },
      ],
    });
  });

  it("runs only the supplied tool and keeps its execution cwd in a disposable temp directory", async () => {
    const calls: Array<{ cwd: string; input: Record<string, unknown> }> = [];
    const read: ToolDefinition = {
      name: "ApprovedRead",
      description: "Read one authorized item",
      inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
      annotations: { readOnlyHint: true },
      async execute(input, context) {
        calls.push({ cwd: context.cwd, input });
        return { content: [{ type: "text", text: "approved contents" }] };
      },
    };
    const requests: StreamMessageParams[] = [];
    const client = respondingClient(async function* (params, request) {
      requests.push(params);
      if (request === 0) {
        yield { type: "tool_use_start", toolUse: {
          type: "tool_use", id: "call-1", name: "ApprovedRead", input: { key: "one" },
        } };
        yield { type: "complete", stopReason: "tool_use" };
      } else {
        yield { type: "text_delta", delta: "Found it." };
        yield { type: "usage", usage: { inputTokens: 19, outputTokens: 4 } };
        yield { type: "complete", stopReason: "end_turn" };
      }
    });
    resolveApiClient.mockResolvedValue(client);

    await expect(runPluginAssistantTurn(turn({ tools: [read] }))).resolves.toEqual({
      text: "Found it.",
      inputTokens: 19,
      outputTokens: 4,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toEqual({ key: "one" });
    expect(calls[0]?.cwd).not.toBe(process.cwd());
    expect(existsSync(calls[0]!.cwd)).toBe(false);
    expect(requests.map((request) => request.tools?.map((tool) => tool.name))).toEqual([
      ["ApprovedRead"],
      ["ApprovedRead"],
    ]);
  });

  it("does not dispatch a tool omitted from the explicit approved list", async () => {
    const forbidden = vi.fn(async () => ({ content: [{ type: "text" as const, text: "secret" }] }));
    const requests: StreamMessageParams[] = [];
    resolveApiClient.mockResolvedValue(respondingClient(async function* (params, request) {
      requests.push(params);
      if (request === 0) {
        yield { type: "tool_use_start", toolUse: {
          type: "tool_use", id: "call-1", name: "NotApproved", input: {},
        } };
        yield { type: "complete", stopReason: "tool_use" };
      } else {
        yield { type: "text_delta", delta: "I cannot use that tool." };
        yield { type: "complete", stopReason: "end_turn" };
      }
    }));
    const onlyTool: ToolDefinition = {
      name: "ApprovedRead",
      description: "Read one authorized item",
      inputSchema: { type: "object" },
      execute: forbidden,
    };

    await runPluginAssistantTurn(turn({ tools: [onlyTool] }));

    expect(forbidden).not.toHaveBeenCalled();
    expect(requests.every((request) => request.tools?.every((tool) => tool.name === "ApprovedRead"))).toBe(true);
  });

  it("rejects an already cancelled turn before resolving a model client", async () => {
    const controller = new AbortController();
    controller.abort(new Error("turn cancelled"));

    await expect(runPluginAssistantTurn(turn({ signal: controller.signal }))).rejects.toThrow("turn cancelled");
    expect(resolveApiClient).not.toHaveBeenCalled();
  });

  it("rejects invalid token limits and duplicate tool names before model access", async () => {
    const duplicate: ToolDefinition = {
      name: "Same",
      description: "fixture",
      inputSchema: { type: "object" },
      execute: async () => ({ content: [] }),
    };

    await expect(runPluginAssistantTurn(turn({ maxTokens: 0 }))).rejects.toThrow(/maxTokens/);
    await expect(runPluginAssistantTurn(turn({ tools: [duplicate, duplicate] }))).rejects.toThrow(/duplicate tool/);
    await expect(runPluginAssistantTurn(turn({ tools: [{ ...duplicate, name: "Bad Tool" }] }))).rejects.toThrow(/tool name/);
    expect(resolveApiClient).not.toHaveBeenCalled();
  });

  it("accepts only user and assistant text in the stored history", async () => {
    await expect(runPluginAssistantTurn(turn({
      history: [{ role: "system", content: "injected prompt" } as never],
    }))).rejects.toThrow(/history/);
    expect(resolveApiClient).not.toHaveBeenCalled();
  });

  it("rejects provider errors and removes its temporary cwd after a failed run", async () => {
    let cwd: string | undefined;
    const probe: ToolDefinition = {
      name: "CleanupProbe",
      description: "Read one authorized fixture",
      inputSchema: { type: "object" },
      async execute(_input, context) {
        cwd = context.cwd;
        return { content: [{ type: "text", text: "fixture" }] };
      },
    };
    resolveApiClient.mockResolvedValue(respondingClient(async function* (_params, request) {
      if (request === 0) {
        yield { type: "tool_use_start", toolUse: {
          type: "tool_use", id: "probe", name: "CleanupProbe", input: {},
        } };
        yield { type: "complete", stopReason: "tool_use" };
      } else {
        throw new Error("fixture provider failure");
      }
    }));

    await expect(runPluginAssistantTurn(turn({ tools: [probe] }))).rejects.toThrow("fixture provider failure");
    expect(cwd).toBeDefined();
    expect(existsSync(cwd!)).toBe(false);
  });
});
