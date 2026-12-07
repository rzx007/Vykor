import { describe, expect, it } from "vitest";
import {
  ModelRequestFailure, type AgentExecutionContext, type StreamEvent,
  type StreamMessageParams, type StreamingMessageClient, type ToolDefinition,
} from "@vykor/agent-contracts";
import { QueryEngine } from "../query-engine.js";
import { ToolRegistry } from "../tools/tool-registry.js";

const complete: StreamEvent = { type: "complete", stopReason: "end_turn" };
const start: StreamEvent = { type: "image_generation_started", imageId: "image_1" };

function fixture(options: {
  supportsNative?: boolean;
  permission?: () => "allow" | "deny" | "ask";
  network?: boolean;
  noHostOptIn?: boolean;
  legacySource?: "agent" | "plugin";
  steered?: AgentExecutionContext["takeSteeredInputs"];
  respond?: (request: StreamMessageParams, count: number) => AsyncIterable<StreamEvent>;
} = {}) {
  const registry = new ToolRegistry();
  const requests: StreamMessageParams[] = [];
  const events: StreamEvent[] = [];
  const invoked: string[] = [];
  const define = (name: string): ToolDefinition => ({
    name, description: name, inputSchema: {},
    async execute() { invoked.push(name); return { content: [] }; },
  });
  registry.register(define("ImageGeneration"), { kind: options.legacySource ?? "agent" });
  registry.register(define("Read"), { kind: "builtin" });
  const client: StreamingMessageClient = {
    supportsNativeImageGeneration: options.supportsNative === false ? undefined : true,
    async *streamMessage(request) {
      requests.push(request);
      if (options.respond) yield* options.respond(request, requests.length);
      else yield complete;
    },
  };
  const engine = new QueryEngine(client, registry, {
    checkTool: async name => ({ action: name === "ImageGeneration" ? options.permission?.() ?? "allow" : "allow" }),
  }, { register() {}, execute: async () => ({ blocked: false }) }, {
    canUseNetwork: () => options.network !== false, modelRetry: { baseDelayMs: 1, maxDelayMs: 1 },
    trajectoryTrackerFactory: false,
  });
  const execution = {
    scope: { signal: new AbortController().signal },
    allowsNativeImageGeneration: options.noHostOptIn ? undefined : true,
    emit: async () => {},
    takeSteeredInputs: options.steered ?? (async () => []),
    closeSteering() {},
  } as AgentExecutionContext;
  return {
    requests, events, invoked, engine,
    async run() {
      for await (const event of engine.submitMessage("ordinary user input", { execution })) events.push(event);
    },
  };
}

describe("chat native image generation", () => {
  it.each([
    { name: "trusted root chat", options: {}, native: true, legacy: false },
    { name: "Ask", options: { permission: () => "ask" as const }, native: false, legacy: true },
    { name: "Deny", options: { permission: () => "deny" as const }, native: false, legacy: true },
    { name: "no network", options: { network: false }, native: false, legacy: true },
    { name: "no host opt-in", options: { noHostOptIn: true }, native: false, legacy: true },
    { name: "other provider", options: { supportsNative: false }, native: false, legacy: true },
    { name: "same-named plugin tool", options: { legacySource: "plugin" as const }, native: false, legacy: true },
  ])("sets the native and legacy tools for $name from the client and permission", async ({ options, native, legacy }) => {
    const f = fixture(options);
    await f.run();
    expect(f.requests[0]?.allowImageGeneration === true).toBe(native);
    expect(f.requests[0]?.tools?.map(tool => tool.name)).toEqual(legacy ? ["ImageGeneration", "Read"] : ["Read"]);
    expect(f.invoked).toEqual([]);
  });

  it("rechecks permission at dispatch and keeps the fallback out of the request", async () => {
    let checks = 0;
    const f = fixture({ permission: () => ++checks === 1 ? "allow" : "deny" });

    await f.run();

    expect(checks).toBe(2);
    expect(f.requests[0]?.allowImageGeneration).toBeUndefined();
    expect(f.requests[0]?.tools?.map(tool => tool.name)).toEqual(["Read"]);
    expect(f.invoked).toEqual([]);
  });

  it("rejects a guessed legacy function without dispatching it", async () => {
    const f = fixture({ async *respond(_request, count) {
      if (count === 1) {
        yield { type: "tool_use_start", toolUse: { type: "tool_use", id: "legacy", name: "ImageGeneration", input: {} } };
        yield { type: "complete", stopReason: "tool_use" };
      } else yield complete;
    } });
    await f.run();
    expect(f.events).toContainEqual(expect.objectContaining({
      type: "tool_use_end", result: expect.objectContaining({ isError: true, executionState: "not_started" }),
    }));
    expect(f.invoked).toEqual([]);
  });

  it.each(["network", "invalid_request"] as const)("never dispatches or compacts to retry %s after an image starts", async kind => {
    const f = fixture({ async *respond(_request, count) {
      if (count !== 1) { yield complete; return; }
      yield start;
      yield { type: "image_generation_completed", imageId: start.imageId, data: new Uint8Array([1]) };
      throw new ModelRequestFailure("context length exceeded", { kind, phase: "stream", retryable: true, contextLengthExceeded: true });
    } });
    await expect(f.run()).rejects.toThrow("context length exceeded");
    expect(f.requests).toHaveLength(1);
    const generation = f.events.find(event => event.type === "generation_started");
    expect(generation).toBeDefined();
    expect(f.events.filter(event => event.type === "image_generation_started")).toEqual([
      { ...generation, ...start },
    ]);
    expect(f.events.map(event => event.type)).not.toContain("image_generation_completed");
    expect(f.events.map(event => event.type)).not.toContain("model_retry");
  });

  it("restores native image permission after real user input during automatic continuation", async () => {
    let boundaries = 0;
    const f = fixture({
      steered: async () => ++boundaries === 2 ? [{ content: "new user input", allowsNativeImageGeneration: true }] : [],
      async *respond(_request, count) {
        yield { type: "text_delta", delta: "reply" };
        yield { type: "complete", stopReason: count < 3 ? "max_tokens" : "end_turn" };
      },
    });
    await f.run();
    expect(f.requests.map(request => request.allowImageGeneration)).toEqual([true, undefined, true]);
    expect(f.requests.every(request => !request.tools?.some(tool => tool.name === "ImageGeneration"))).toBe(true);
  });

  it("does not inherit native image permission from the prior input on an unverified steer", async () => {
    let steered = false;
    const f = fixture({
      steered: async () => {
        if (steered) return [];
        steered = true;
        return [{ content: "steered input from another source" }];
      },
    });
    await f.run();
    expect(f.requests.map(request => request.allowImageGeneration)).toEqual([true, undefined]);
  });
});
