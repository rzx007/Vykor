import type { AgentEventInput, StreamEvent } from "@vykor/agent-contracts";
import { describe, expect, it } from "vitest";
import { FrameworkAgentRun, streamEventToAgentEvent } from "./framework-run.test-support.js";
import { AgentEventBus } from "../../../kernel/event-source.js";


describe("streamEventToAgentEvent", () => {
  it("delivers native image bytes only to the durable host sink", async () => {
    const identity = { imageId: "image_1", generationId: "generation_1", attempt: 1 };
    const bytes = Uint8Array.of(1, 2, 3);
    const seen: AgentEventInput[] = [];
    const durable: AgentEventInput[] = [];
    const bus = new AgentEventBus(event => { durable.push(event); });
    bus.subscribe(event => { seen.push(event); });
    const run = new FrameworkAgentRun({
      agentId: "a", ids: { inputId: "i", runId: "r", traceId: "t" }, content: "work", delivery: "queue",
      eventBus: bus,
      session: { id: "s", getHistory: () => [], submitMessage: async function* (): AsyncIterable<StreamEvent> {
        yield { type: "image_generation_started", ...identity };
        yield { type: "image_generation_completed", ...identity, data: bytes };
        yield { type: "complete", stopReason: "end_turn" };
      } },
      runtime: { queryEngine: { getTotalUsage: () => ({ inputTokens: 0, outputTokens: 0 }) } },
      effects: {}, children: { cwd: "/repo", createController: () => ({}) }, onSettled: () => {},
    });
    await run.result;
    expect(durable.find(event => event.type === "output.image.completed")).toMatchObject({
      data: { ...identity, data: bytes },
    });
    expect(seen.find(event => event.type === "output.image.started")).toMatchObject({ data: identity });
    expect(seen.some(event => event.type === "output.image.completed")).toBe(false);
  });

  it("forwards complete tool feedback through the SDK event bus", async () => {
    const result = {
      content: [{ type: "text" as const, text: "[tool-result kind=policy execution=not_started]" }, { type: "text" as const, text: "body".repeat(10000) }],
      isError: true, failureKind: "policy" as const, executionState: "not_started" as const,
      recoveryHint: "先检查条件", compactSummary: "policy; not_started",
      metadata: { recoveryGuard: "repeated_failed_call" },
    } satisfies Extract<AgentEventInput, { type: "tool.completed" }>["data"]["result"];
    const events: AgentEventInput[] = [];
    const run = new FrameworkAgentRun({
      agentId: "a", ids: { inputId: "i", runId: "r", traceId: "t" }, content: "work", delivery: "queue",
      eventBus: new AgentEventBus((event) => { events.push(event); }),
      session: { id: "s", getHistory: () => [], submitMessage: async function* (): AsyncIterable<StreamEvent> {
        yield { type: "tool_use_end", toolUseId: "call-1", result };
        yield { type: "complete", stopReason: "end_turn" };
      } } as any,
      runtime: { queryEngine: { getTotalUsage: () => ({ inputTokens: 0, outputTokens: 0 }) } } as any,
      effects: {} as any, children: { cwd: "/repo", createController: () => ({}) } as any, onSettled: () => {},
    });
    await run.result;
    expect(events.find((event) => event.type === "tool.completed")).toMatchObject({ data: { toolUseId: "call-1", result } });
  });
  it("maps reasoning deltas to output.reasoning.delta", () => {
    expect(
      streamEventToAgentEvent({
        type: "reasoning_delta",
        delta: "想法",
        source: "reasoning_content",
      }),
    ).toEqual({
      type: "output.reasoning.delta",
      data: { delta: "想法", source: "reasoning_content" },
    });
  });

  it("maps text deltas with their phase", () => {
    expect(
      streamEventToAgentEvent({ type: "text_delta", delta: "答", phase: "commentary" }),
    ).toEqual({
      type: "output.text.delta",
      data: { delta: "答", phase: "commentary" },
    });
  });

  it("leaves other events to the caller", () => {
    expect(streamEventToAgentEvent({ type: "complete", stopReason: "stop" })).toBeUndefined();
  });

  it("maps generation starts, retries, and attempt settlements", () => {
    expect(
      streamEventToAgentEvent({
        type: "generation_started",
        generationId: "g1",
        attempt: 2,
      }),
    ).toEqual({
      type: "output.generation.started",
      data: { generationId: "g1", attempt: 2 },
    });

    expect(
      streamEventToAgentEvent({
        type: "model_retry",
        generationId: "g1",
        attempt: 1,
        retryNumber: 2,
        maxRetries: 5,
        reason: "network",
        nextRetryAt: 2_000,
        recoveryDeadlineAt: 180_000,
      }),
    ).toEqual({
      type: "model.retry.scheduled",
      data: {
        generationId: "g1",
        attempt: 1,
        retryNumber: 2,
        maxRetries: 5,
        reason: "network",
        nextRetryAt: 2_000,
        recoveryDeadlineAt: 180_000,
      },
    });

    expect(
      streamEventToAgentEvent({
        type: "model_attempt_finished",
        generationId: "g1",
        attempt: 2,
        status: "completed",
        usageStatus: "complete",
        usage: { inputTokens: 5, outputTokens: 2 },
      }),
    ).toEqual({
      type: "model.attempt.finished",
      data: {
        generationId: "g1",
        attempt: 2,
        status: "completed",
        usageStatus: "complete",
        usage: { inputTokens: 5, outputTokens: 2 },
      },
    });
  });
});
