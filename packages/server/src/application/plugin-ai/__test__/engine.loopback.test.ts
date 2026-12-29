import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { Settings } from "@vykor/host-config";
import type { ToolDefinition } from "@vykor/agent-contracts";
import { runPluginAssistantTurn } from "../engine.js";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  })));
});

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

function sse(response: import("node:http").ServerResponse, events: unknown[]) {
  response.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
  for (const event of events) response.write(`data: ${JSON.stringify(event)}\n\n`);
  response.write("data: [DONE]\n\n");
  response.end();
}

function localSettings(baseUrl: string): Settings {
  return {
    model: "local-test-model",
    provider: "openai",
    apiFormat: "openai",
    baseUrl,
    apiKey: "loopback-only-test-key",
    systemPrompt: "PRIVATE_PRIMARY_AGENT_PROMPT_SHOULD_NOT_APPEAR",
    maxTurns: 1,
    permission: { mode: "default" },
  } as Settings;
}

describe("plugin assistant loopback integration", () => {
  it("uses the real provider adapter for a tool call without sending daemon prompt or key as context", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
        const call = bodies.length;
        if (call === 1) {
          sse(response, [
            { id: "loopback-1", object: "chat.completion.chunk", created: 1, model: "local-test-model", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "ApprovedRead", arguments: "{\"key\":\"one\"}" } }] }, finish_reason: null }] },
            { id: "loopback-1", object: "chat.completion.chunk", created: 1, model: "local-test-model", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
            { id: "loopback-1", object: "chat.completion.chunk", created: 1, model: "local-test-model", choices: [], usage: { prompt_tokens: 11, completion_tokens: 2, total_tokens: 13 } },
          ]);
          return;
        }
        sse(response, [
          { id: "loopback-2", object: "chat.completion.chunk", created: 2, model: "local-test-model", choices: [{ index: 0, delta: { content: "Loopback answer." }, finish_reason: null }] },
          { id: "loopback-2", object: "chat.completion.chunk", created: 2, model: "local-test-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
          { id: "loopback-2", object: "chat.completion.chunk", created: 2, model: "local-test-model", choices: [], usage: { prompt_tokens: 15, completion_tokens: 3, total_tokens: 18 } },
        ]);
      });
    });
    const baseUrl = await listen(server);
    const calls: Array<{ input: Record<string, unknown>; cwd: string }> = [];
    const tool: ToolDefinition = {
      name: "ApprovedRead",
      description: "Read one test fixture",
      inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
      annotations: { readOnlyHint: true },
      async execute(input, context) {
        calls.push({ input, cwd: context.cwd });
        return { content: [{ type: "text", text: "loopback fixture" }] };
      },
    };

    const result = await runPluginAssistantTurn({
      settings: localSettings(baseUrl),
      system: "Only this assistant prompt is permitted.",
      history: [{ role: "user", content: "Earlier local question" }],
      input: "Use the approved local reader.",
      signal: new AbortController().signal,
      maxTokens: 96,
      tools: [tool],
    });

    expect(result).toEqual({ text: "Loopback answer.", inputTokens: 26, outputTokens: 5 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toEqual({ key: "one" });
    expect(calls[0]?.cwd).not.toBe(process.cwd());
    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.tools).toHaveLength(1);
    const serialized = JSON.stringify(bodies);
    expect(serialized).toContain("Only this assistant prompt is permitted.");
    expect(serialized).not.toContain("PRIVATE_PRIMARY_AGENT_PROMPT_SHOULD_NOT_APPEAR");
    expect(serialized).not.toContain("loopback-only-test-key");
    expect(serialized).toContain("loopback fixture");
  });

  it("cancels an in-flight loopback request and never executes a tool", async () => {
    let requestReceived!: () => void;
    const received = new Promise<void>((resolve) => { requestReceived = resolve; });
    const server = createServer((request) => {
      request.on("data", () => {});
      request.on("end", requestReceived);
    });
    const baseUrl = await listen(server);
    const controller = new AbortController();
    let executions = 0;
    const tool: ToolDefinition = {
      name: "ApprovedRead",
      description: "Read one test fixture",
      inputSchema: { type: "object" },
      async execute() { executions++; return { content: [{ type: "text", text: "should not run" }] }; },
    };

    const running = runPluginAssistantTurn({
      settings: localSettings(baseUrl),
      system: "Cancellation fixture.",
      history: [],
      input: "Wait for cancellation.",
      signal: controller.signal,
      maxTokens: 96,
      tools: [tool],
    });
    await received;
    controller.abort(new Error("local test cancellation"));
    await expect(running).rejects.toThrow("local test cancellation");
    expect(executions).toBe(0);
  });
});
