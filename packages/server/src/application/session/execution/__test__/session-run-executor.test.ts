import { hostedAgentFixture } from "../../../../../test-helpers/hosted-agent.js";
import type { AgentExecutionLimits, AgentRunHandle } from "@vykor/agent-contracts";
import type { AgentCapabilitySnapshot } from "@vykor/agent-runtime";
import type {AgentRunContribution} from "@vykor/agent-contracts";
import type {GoalReadSnapshot} from "../../../goals/goal-read-tool.js";
import type {GoalRunBinding} from "../../../goals/goal-run-contribution.js";
import { createRunCapabilityView } from "@vykor/agent-runtime";
import { ToolRegistry } from "@vykor/core";
import { describe, expect, it, vi } from "vitest";

import {
  SessionRunExecutor,
  type SessionRunExecutorContext,
} from "../session-run-executor.js";

function borrowedAgentFixture(agent: Parameters<typeof hostedAgentFixture>[0], close = async () => {}) {
  return { ...hostedAgentFixture(agent), release() {}, close };
}

const selectedPlugin = {
  getPluginCandidates: () => [{ pluginId: "selected", displayName: "Selected", description: "Selected", version: "1", behaviorDigest: "selected-digest" }],
  validatePluginScope: async () => {},
};

describe("SessionRunExecutor", () => {
  it.each(["vykor-ui-v1", undefined, "unknown-version"])("uses the admitted reply presentation %s for this run only", async (replyPresentation) => {
    const store = createStore({ metadata: { replyPresentation } });
    const submitMessage = vi.fn((_content: unknown, _options: { contribution?: AgentRunContribution }) => completedHandle());
    const executor = new SessionRunExecutor({
      data: store.data, attachments: store.attachments,
      agentPool: { configured: true, acquireHostedSessionForRun: async () => borrowedAgentFixture({ setModel: () => {}, submitMessage }), close: async () => {}, closeIfStale: async () => {} } as any,
      events: { checkpoint: () => 0, publishSince: () => {} },
      transcriptProjection: { finalizeRunParts: () => {} } as any,
      traceIdForRun: () => "trace-1", log: () => {},
    });
    await executor.execute({ sessionId: "s1", inputId: "input-1", runId: "run-1" },
      { signal: new AbortController().signal, registerHandle: async () => {} });
    expect(submitMessage).toHaveBeenCalledOnce();
    const guidance = submitMessage.mock.calls[0]?.[1].contribution?.systemGuidance;
    if (replyPresentation === "vykor-ui-v1") expect(guidance ?? "").toContain('root = FilterableTable(');
    else expect(guidance).toBeUndefined();
  });
  it.each(["run", "input"])("passes the persisted %s output schema to the actual submit entry", async source => {
    const schema = { type: "object", properties: { path: { type: "string" } }, required: ["path"] };
    const store = createStore(source === "input" ? { metadata: { outputSchema: schema } } : {});
    if (source === "run") Object.assign(store.spies.getRun(), { metadata: { outputSchema: schema } });
    const submitMessage = vi.fn(() => completedHandle());
    const executor = new SessionRunExecutor({
      data: store.data, attachments: store.attachments,
      agentPool: { configured: true, acquireHostedSessionForRun: async () => borrowedAgentFixture({ setModel: () => {}, submitMessage }), close: async () => {}, closeIfStale: async () => {} } as any,
      events: { checkpoint: () => 0, publishSince: () => {} },
      transcriptProjection: { finalizeRunParts: () => {} } as any,
      traceIdForRun: () => "trace-1", log: () => {},
    });
    await executor.execute({ sessionId: "s1", inputId: "input-1", runId: "run-1" },
      { signal: new AbortController().signal, registerHandle: async () => {} });
    expect(submitMessage).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ outputContract: { schema } }));
  });
  it("rejects conflicting stored Input and Run schemas before submitting to the agent", async () => {
    const store = createStore({ metadata: { outputSchema: { type: "string" } } });
    Object.assign(store.spies.getRun(), { metadata: { outputSchema: { type: "object" } } });
    const submitMessage = vi.fn(() => completedHandle());
    const executor = new SessionRunExecutor({ data: store.data, attachments: store.attachments,
      agentPool: { configured: true, acquireHostedSessionForRun: async () => borrowedAgentFixture({ setModel: () => {}, submitMessage }), close: async () => {}, closeIfStale: async () => {} } as any,
      events: { checkpoint: () => 0, publishSince: () => {} }, transcriptProjection: { finalizeRunParts: () => {} } as any,
      traceIdForRun: () => "trace-1", log: () => {},
    });
    await executor.execute({ sessionId: "s1", inputId: "input-1", runId: "run-1" }, { signal: new AbortController().signal, registerHandle: async () => {} });
    expect(submitMessage).not.toHaveBeenCalled();
    expect(store.spies.getRun()).toMatchObject({ status: "failed", error: expect.stringContaining("Conflicting stored output schemas") });
  });
  it("exposes multiple eligible plugins without a selection request or a manual session selection", async () => {
    const f = autoSelectionFixture();
    await f.execute();
    expect(f.waitForPluginMcp).not.toHaveBeenCalled();
    expect(f.observed).toEqual([[["office", "knowledge"], "Public", "Office", "Knowledge"]]);
    expect(f.requests).toBe(0);
    expect(f.store.spies.getRun()).toMatchObject({ metadata: { pluginId: null, pluginSelection: { status: "resolved", source: "auto", scopeVersion: 2, pluginIds: ["office", "knowledge"] } } });
    expect(f.store.spies.getSession().metadata).not.toHaveProperty("activePluginId");
    expect(f.store.spies.getInput().metadata).not.toHaveProperty("pluginId");
  });
  it("waits for the explicitly selected plugin before building the run view", async () => {
    const f = autoSelectionFixture();
    const ready = Promise.withResolvers<void>();
    f.waitForPluginMcp.mockReturnValueOnce(ready.promise);
    Object.assign(f.store.spies.getRun(), { metadata: { pluginId: "knowledge" } });
    const run = f.execute();
    try {
      await vi.waitFor(() => expect(f.waitForPluginMcp).toHaveBeenCalledExactlyOnceWith(["knowledge"], f.controller.signal));
      expect(f.createView).not.toHaveBeenCalled();
      expect(f.observed).toEqual([]);
    } finally {
      ready.resolve();
      await run;
    }
    expect(f.observed).toEqual([[["knowledge"], "Public", "Knowledge"]]);
  });
  it("keeps the Agent available when a plugin fails before the turn is submitted", async () => {
    const f = autoSelectionFixture();
    Object.assign(f.store.spies.getRun(), { metadata: { pluginId: "knowledge" } });
    f.waitForPluginMcp.mockRejectedValueOnce(new Error("Plugin connection closed during preparation"));
    await f.execute();
    expect(f.store.spies.getRun()).toMatchObject({ status: "failed", error: "Plugin connection closed during preparation" });
    expect(f.close).not.toHaveBeenCalled();
    expect(f.release).toHaveBeenCalledOnce();
  });
  it("reuses a resolved no-plugin result instead of selecting again on retry", async () => {
    const f = autoSelectionFixture(null);
    await f.execute();
    await f.execute();
    expect(f.requests).toBe(0);
    expect(f.observed).toEqual([[[], "Public"], [[], "Public"]]);
  });
  it("does not inherit the previous automatic decision into a new Run", async () => {
    const f = autoSelectionFixture();
    await f.execute();
    Object.assign(f.store.spies.getRun(), { metadata: {} });
    await f.execute();
    expect(f.requests).toBe(0);
    expect(f.observed).toHaveLength(2);
  });
  it("persists only healthy plugins when automatic plugin preparation fails", async () => {
    const f = autoSelectionFixture();
    f.preparationFailures.add("office");
    await f.execute();
    expect(f.observed).toEqual([[["knowledge"], "Public", "Knowledge"]]);
    expect(f.store.spies.getRun()).toMatchObject({ metadata: { pluginSelection: {
      pluginIds: ["knowledge"], candidates: [expect.objectContaining({ pluginId: "knowledge" })],
    } } });
  });
  it("fails recovery when a previously prepared plugin can no longer prepare", async () => {
    const f = autoSelectionFixture();
    await f.execute();
    f.observed.length = 0;
    f.preparationFailures.add("office");
    await f.execute();
    expect(f.observed).toEqual([]);
    expect(f.store.spies.getRun()).toMatchObject({ status: "failed", metadata: { pluginSelection: { pluginIds: ["office", "knowledge"] } } });
  });
  it("does not replace a saved automatic selection with public capabilities when plugins are disabled before recovery", async () => {
    const f = autoSelectionFixture();
    await f.execute();
    const previous = (f.store.spies.getRun() as any).metadata.pluginSelection;
    f.observed.length = 0;
    f.store.spies.getSession.mockReturnValue({ ...f.store.spies.getSession(), metadata: {
      runtime: { model: "gpt-test", pluginsEnabled: false },
    } } as any);
    await f.execute();
    expect(f.requests).toBe(0);
    expect(f.observed).toEqual([]);
    expect(f.store.spies.getRun()).toMatchObject({ status: "failed", metadata: { pluginId: null, pluginSelection: previous } });
  });
  it.each(["manual", "disabled", "auto-disabled", "unavailable-manual"])("does not make a selection request for %s", async kind => {
    const f = autoSelectionFixture();
    if (kind === "manual") Object.assign(f.store.spies.getRun(), { metadata: { pluginId: "knowledge" } });
    else f.store.spies.getSession.mockReturnValue({ ...f.store.spies.getSession(), metadata: {
      runtime: { model: "gpt-test", ...(kind === "disabled" ? { pluginsEnabled: false } : kind === "auto-disabled" ? { pluginAutoSelectionEnabled: false } : {}) },
      ...(kind === "unavailable-manual" ? { activePluginId: "removed" } : {}),
    } } as any);
    if (kind === "unavailable-manual" || kind === "auto-disabled") f.store.spies.getInput.mockReturnValue({ ...f.store.spies.getInput(), metadata: {
      pluginScope: { scopeVersion: 2, source: "none", pluginIds: [], candidates: [] },
    } } as any);
    await f.execute();
    expect(f.requests).toBe(0);
    expect(f.observed[0]).toEqual(kind === "manual" ? [["knowledge"], "Public", "Knowledge"] : [[], "Public"]);
  });
  it("does not submit the main model after cancellation during selection", async () => {
    const f = autoSelectionFixture();
    f.controller.abort(new Error("cancelled"));
    await f.execute();
    expect(f.observed).toEqual([]);
    expect(f.store.spies.getRun()).toMatchObject({ status: "interrupted" });
  });
  it.each([false, true])("binds goal callbacks to the admitted Run only when it has a Goal (goal=%s)", async goalRun => {
    const store = createStore();
    const snapshot: GoalReadSnapshot = { goalId: "g1", objectiveVersion: 2, objective: "finish the current work", status: "active",
      autoTurnsUsed: 0, maxAutoTurns: 0, knownTokens: 0, usageIncomplete: false };
    store.goals.getGoal.mockReturnValue({
      id: "g1", sessionId: "s1", objective: snapshot.objective, objectiveVersion: 2, revision: 0, status: "active",
      currentRunId: "run-1", autoTurnsUsed: 0, maxAutoTurns: 0,
      usage: { knownTokens: 0, incomplete: false, unknownAttempts: 0, partialAttempts: 0, inFlightAttempts: 0, runTimeMs: 0, seq: 0, updatedAt: 1 },
      createdAt: 1, updatedAt: 1,
    });
    if (goalRun) Object.assign(store.spies.getRun(), { metadata: { goalId: "g1", goalObjectiveVersion: 2 } });
    const readGoalSnapshot = vi.fn(async () => snapshot);
    const submitGoalUpdate = vi.fn(async () => ({ recorded: true as const }));
    const update = { status: "completed", reason: "checked current files" };
    let observedGoal: AgentRunContribution | undefined;
    let observedLimits: AgentExecutionLimits | undefined;
    const checkGoalRunExecution = vi.fn();
    const executor = new SessionRunExecutor({
      data: store.data, attachments: store.attachments, goals: store.goals,
      readGoalSnapshot, submitGoalUpdate,
      checkGoalExecution: vi.fn(), checkGoalRunExecution,
      agentPool: { configured: true, acquireHostedSessionForRun: async function(...args:any[]){return borrowedAgentFixture(await (this.acquireSession as any)(...args), () => (this.close as any)(...args));},
acquireSession: async () => ({
        submitMessage: (_content: unknown, options: { contribution?: AgentRunContribution; limits?: AgentExecutionLimits }) => {
          observedGoal = options.contribution;
          observedLimits = options.limits;
          const handle = completedHandle();
          return { ...handle, result: (async () => {
            if (options.contribution) {
              expect(options.contribution.systemGuidance).toContain(snapshot.objective);
              expect((await options.contribution.tools!.find(item=>item.definition.name==="GoalUpdate")!.definition.execute(update,{cwd:"/repo"})).isError).not.toBe(true);
            }
            return handle.result;
          })() };
        },
      }), close: async () => {}, closeIfStale: async () => {} } as any,
      events: { checkpoint: () => 1, publishSince: () => {} },
      transcriptProjection: { finalizeRunParts: () => {} } as any, traceIdForRun: () => "trace-1", log: () => {},
    });
    await executor.execute({ sessionId: "s1", inputId: "input-1", runId: "run-1" },
      { signal: new AbortController().signal, registerHandle: async () => {} });
    if (goalRun) {
      expect(observedGoal?.tools?.map(item=>item.definition.name)).toEqual(["GoalUpdate","GoalRead"]);
      expect(readGoalSnapshot).toHaveBeenCalledExactlyOnceWith("g1", 2, "run-1");
      expect(submitGoalUpdate).toHaveBeenCalledExactlyOnceWith("g1", 2, "run-1", update);
      checkGoalRunExecution.mockClear();
      const child = observedLimits!.forChildRun!("child-run");
      await child.check("run"); // Before run.started is projected, authorize through the parent.
      await child.check("model");
      await child.check("run"); // A later run check cannot borrow the parent again.
      const nested = child.forChildRun!("nested-run");
      await nested.check("run");
      await nested.check("tool", { toolName: "Write", toolAttemptId: "write-1" });
      expect(checkGoalRunExecution.mock.calls).toEqual([
        ["g1", 2, "run-1", "child", undefined],
        ["g1", 2, "child-run", "model", undefined],
        ["g1", 2, "child-run", "run", undefined],
        ["g1", 2, "child-run", "child", undefined],
        ["g1", 2, "nested-run", "tool", { toolName: "Write", toolAttemptId: "write-1" }],
      ]);
    } else {
      expect(observedGoal).toBeUndefined();
      expect(readGoalSnapshot).not.toHaveBeenCalled();
      expect(submitGoalUpdate).not.toHaveBeenCalled();
      expect(observedLimits).toBeUndefined();
    }
  });

  it.each([false, true])("passes the captured view to the Agent without extra execution (failure=%s)", async (fail) => {
    const store = createStore();
    const view = createRunCapabilityView({ toolRegistry: new ToolRegistry() });
    let submittedView: unknown;
    const executor = new SessionRunExecutor({
      data: store.data, attachments: store.attachments, goals: store.goals,
      agentPool: { configured: true, acquireHostedSessionForRun: async function(...args:any[]){return borrowedAgentFixture(await (this.acquireSession as any)(...args), () => (this.close as any)(...args));},
acquireSession: async () => ({
        createRunCapabilityView: () => view,
        submitMessage: (_content: unknown, options: { capabilityView: unknown }) => {
          submittedView = options.preparation.fixtureView;
          if (fail) throw new Error("submission failed");
          return completedHandle();
        },
      }), close: async () => {}, closeIfStale: async () => {} } as any,
      events: { checkpoint: () => 1, publishSince: () => {} },
      transcriptProjection: { finalizeRunParts: () => {} } as any,
      traceIdForRun: () => "trace-1", log: () => {},
    });
    await executor.execute({ sessionId: "s1", inputId: "input-1", runId: "run-1" },
      { signal: new AbortController().signal, registerHandle: async () => {} });
    expect(submittedView).toBe(view);
  });
  it("records a selected plugin preparation failure before submitting to the model", async () => {
    const store = createStore();
    Object.assign(store.spies.getRun(), { metadata: { pluginId: "selected", retained: "yes" } });
    let modelCalls = 0;
    const executor = new SessionRunExecutor({
      data: store.data,
      attachments: store.attachments,
      goals: store.goals,
      agentPool: { configured: true, acquireHostedSessionForRun: async function(...args:any[]){return borrowedAgentFixture(await (this.acquireSession as any)(...args), () => (this.close as any)(...args));},
acquireSession: async () => ({
        setModel: () => {},
        ...selectedPlugin,
        createRunCapabilityView: (pluginId?: string) => createRunCapabilityView({
          toolRegistry: new ToolRegistry(), pluginIds: new Set(["selected"]),
          pluginPreparationErrors: new Map([["selected", ["Native Tools: registration exploded"]]]),
        }, pluginId),
        submitMessage: () => { modelCalls++; return completedHandle(); },
      }), close: async () => {}, closeIfStale: async () => {} } as any,
      events: { checkpoint: () => 1, publishSince: () => {} },
      transcriptProjection: { finalizeRunParts: () => {} } as any,
      traceIdForRun: () => "trace-1", log: () => {},
    });
    await executor.execute({ sessionId: "s1", inputId: "input-1", runId: "run-1" },
      { signal: new AbortController().signal, registerHandle: async () => {} });
    expect(modelCalls).toBe(0);
    expect(store.spies.getRun()).toMatchObject({
      status: "failed", error: expect.stringContaining("registration exploded"),
      metadata: { pluginId: "selected", retained: "yes", pluginPreparation: {
        status: "failed", pluginId: "selected", error: expect.stringContaining("registration exploded"),
      } },
    });
  });
  it("materializes a plugin-agent-only input using the captured View description, never its body", async () => {
    const store = createStore();
    store.spies.getInput.mockReturnValue({ ...store.spies.getInput(), items: [{ type: "capability", kind: "plugin_agent", pluginId: "selected", agentId: "selected:review", displayName: "Spoofed label" }], content: "@Spoofed label" } as any);
    Object.assign(store.spies.getRun(), { metadata: { pluginId: "selected" } });
    const view = createRunCapabilityView({ toolRegistry: new ToolRegistry(), pluginIds: new Set(["selected"]), agents: [{ ownerPluginId: "selected", definition: {
      name: "selected:review", description: "Trusted review description", systemPrompt: "SECRET child body",
    } }] }, "selected");
    let submitted = "";
    const executor = new SessionRunExecutor({
      data: store.data,
      attachments: store.attachments,
      goals: store.goals,
      agentPool: { configured: true, acquireHostedSessionForRun: async function(...args:any[]){return borrowedAgentFixture(await (this.acquireSession as any)(...args), () => (this.close as any)(...args));},
acquireSession: async () => ({
        ...selectedPlugin,
        setModel: () => {}, createRunCapabilityView: () => view,
        submitMessage: (content: string) => { submitted = content; return completedHandle(); },
      }), close: async () => {}, closeIfStale: async () => {} } as any,
      events: { checkpoint: () => 1, publishSince: () => {} }, transcriptProjection: { finalizeRunParts: () => {} } as any,
      traceIdForRun: () => "trace-1", log: () => {},
    });
    await executor.execute({ sessionId: "s1", inputId: "input-1", runId: "run-1" }, { signal: new AbortController().signal, registerHandle: async () => {} });
    expect(submitted).toContain('"subagentType":"selected:review"');
    expect(submitted).toContain("Trusted review description");
    expect(submitted).not.toContain("SECRET child body");
  });
  it("builds from the warm runtime using the durable Run owner and passes its captured bindings", async () => {
    const store = createStore({ metadata: { pluginId: "forged-input-owner" } });
    Object.assign(store.spies.getRun(), { metadata: { pluginId: "selected" } });
    const registry = new ToolRegistry();
    registry.register({ name: "Selected", description: "selected", inputSchema: {}, execute: async () => ({ content: [] }) },
      { kind: "plugin", id: "selected" });
    const observed: string[][] = [];
    const executor = new SessionRunExecutor({
      data: store.data,
      attachments: store.attachments,
      goals: store.goals,
      agentPool: {
        configured: true,
        acquireHostedSessionForRun: async function(...args:any[]){return borrowedAgentFixture(await (this.acquireSession as any)(...args), () => (this.close as any)(...args));},
acquireSession: async () => ({
          setModel: () => {},
          ...selectedPlugin,
          createRunCapabilityView: (pluginId?: string) => createRunCapabilityView({ toolRegistry: registry, pluginIds: new Set(["selected"]) }, pluginId),
          submitMessage: (_content: unknown, options: any) => {
            observed.push([options.preparation.fixtureView?.pluginId, ...options.preparation.fixtureView?.tools.keys() ?? []]);
            return completedHandle();
          },
        }),
        close: async () => {}, closeIfStale: async () => {},
      } as any,
      events: { checkpoint: () => 1, publishSince: () => {} },
      transcriptProjection: { finalizeRunParts: () => {} } as any,
      traceIdForRun: () => "trace-1", log: () => {},
    });
    await executor.execute({ sessionId: "s1", inputId: "input-1", runId: "run-1" },
      { signal: new AbortController().signal, registerHandle: async () => {} });
    expect(observed).toEqual([["selected", "Selected"]]);
  });

  it("submits admitted identities and registers the live run handle", async () => {
    const handle = completedHandle();
    const submitMessage = vi.fn(() => handle);
    const agent = { setModel: vi.fn(), submitMessage };
    const store = createStore();
    const registerHandle = vi.fn(async () => {});
    const postRunMaintenance = { run: vi.fn(async () => {}) };
    const closeIfStale = vi.fn(async () => {});
    const executorWithMaintenance = new SessionRunExecutor({
      data: store.data,
      attachments: store.attachments,
      goals: store.goals,
      agentPool: {
        configured: true,
        acquireHostedSessionForRun: async function(...args:any[]){return borrowedAgentFixture(await (this.acquireSession as any)(...args), () => (this.close as any)(...args));},
acquireSession: vi.fn(async () => agent),
        close: vi.fn(async () => {}),
        closeIfStale,
      } as any,
      events: { checkpoint: vi.fn(() => 1), publishSince: vi.fn() },
      transcriptProjection: { finalizeRunParts: vi.fn() },
      traceIdForRun: () => "trace-1",
      log: vi.fn(),
      postRunMaintenance,
    });

    await executorWithMaintenance.execute(
      { sessionId: "s1", inputId: "input-1", runId: "run-1" },
      { signal: new AbortController().signal, registerHandle },
    );

    expect(submitMessage).toHaveBeenCalledWith("hello", {
      inputItems: [{ type: "text", text: "hello" }],
      signal: expect.any(AbortSignal),
      delivery: "queue",
      metadata: { requestedBy: "test", traceId: "trace-1" },
      ids: { inputId: "input-1", runId: "run-1", traceId: "trace-1" },
    });
    expect(agent.setModel).not.toHaveBeenCalled();
    expect(registerHandle).toHaveBeenCalledWith(handle);
    expect(postRunMaintenance.run).toHaveBeenCalledWith("s1", "run-1", expect.objectContaining({memory:expect.anything(),plugins:expect.anything()}), undefined);
    expect(closeIfStale).toHaveBeenCalledWith("s1");
  });

  it("submits one ordered Skill instruction for structured skill items", async () => {
    const submitMessage = vi.fn(() => completedHandle());
    const store = createStore({
      items: [
        { type: "text", text: "draw " },
        { type: "skill", name: "archify", path: "/repo/.agents/skills/archify/SKILL.md" },
        { type: "text", text: " now " },
        { type: "skill", name: "review", path: "/repo/.agents/skills/review/SKILL.md" },
      ],
    });
    const executor = new SessionRunExecutor({
      data: store.data,
      attachments: store.attachments,
      goals: store.goals,
      agentPool: {
        configured: true,
        acquireHostedSessionForRun: async function(...args:any[]){return borrowedAgentFixture(await (this.acquireSession as any)(...args), () => (this.close as any)(...args));},
acquireSession: vi.fn(async () => ({ setModel: vi.fn(), submitMessage })),
        close: vi.fn(),
      } as any,
      events: { checkpoint: () => 1, publishSince: vi.fn() },
      transcriptProjection: { finalizeRunParts: vi.fn() },
      resolveSkillCatalog: vi.fn(async () => ({
        resolvePath: (path: string) => ({
          "/repo/.agents/skills/archify/SKILL.md": { name: "archify", path },
          "/repo/.agents/skills/review/SKILL.md": { name: "review", path },
        }[path]),
      })),
      traceIdForRun: () => "trace-1",
      log: vi.fn(),
    });

    await executor.execute(
      { sessionId: "s1", inputId: "input-1", runId: "run-1" },
      { signal: new AbortController().signal, registerHandle: vi.fn() },
    );

    expect(submitMessage).toHaveBeenCalledWith(
      "用户显式选择了以下技能，请按出现顺序使用 Skill 工具的 { name, path } 加载并遵循：\n" +
        "1. archify (path: /repo/.agents/skills/archify/SKILL.md)\n" +
        "2. review (path: /repo/.agents/skills/review/SKILL.md)\n\n" +
        "用户输入：\ndraw $archify now $review",
      expect.objectContaining({
        metadata: { requestedBy: "test", traceId: "trace-1" },
      }),
    );
  });

  it("falls back to a durable failure when agent creation fails before events", async () => {
    const store = createStore();
    const publishSince = vi.fn();
    const close = vi.fn(async () => {});
    const finalizeRunParts = vi.fn();
    const executor = new SessionRunExecutor({
      data: store.data,
      attachments: store.attachments,
      goals: store.goals,
      agentPool: {
        configured: true,
        acquireHostedSessionForRun: async function(...args:any[]){return borrowedAgentFixture(await (this.acquireSession as any)(...args), () => (this.close as any)(...args));},
acquireSession: vi.fn(async () => { throw new Error("agent failed"); }),
        close,
      } as any,
      events: { checkpoint: () => 7, publishSince },
      transcriptProjection: { finalizeRunParts },
      traceIdForRun: () => "trace-1",
      log: vi.fn(),
    });

    await executor.execute(
      { sessionId: "s1", inputId: "input-1", runId: "run-1" },
      { signal: new AbortController().signal, registerHandle: vi.fn() },
    );

    expect(close).not.toHaveBeenCalled();
    expect(finalizeRunParts).toHaveBeenCalledWith("s1", "run-1", "failed");
    expect(store.spies.updateRun).toHaveBeenCalledWith("run-1", { status: "failed", error: "agent failed" });
    expect(publishSince).toHaveBeenCalledWith(7);
  });

  it("terminalizes the durable run even when failed-agent cleanup also fails", async () => {
    const store = createStore();
    const closeError = new Error("close failed");
    const log = vi.fn();
    const executor = new SessionRunExecutor({
      data: store.data,
      attachments: store.attachments,
      goals: store.goals,
      agentPool: {
        configured: true,
        acquireHostedSessionForRun: async () => borrowedAgentFixture({
          submitMessage: () => { throw new Error("agent failed"); },
        }, async () => { throw closeError; }),
      } as any,
      events: { checkpoint: () => 3, publishSince: vi.fn() },
      transcriptProjection: { finalizeRunParts: vi.fn() },
      traceIdForRun: () => "trace-1",
      log,
    });

    await executor.execute(
      { sessionId: "s1", inputId: "input-1", runId: "run-1" },
      { signal: new AbortController().signal, registerHandle: vi.fn() },
    );

    expect(store.spies.updateRun).toHaveBeenCalledWith("run-1", { status: "failed", error: "agent failed" });
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      event: "session.agent.cleanup_failed",
      error: "close failed",
    }));
  });

  it("submits ordered native image blocks only after routing succeeds", async () => {
    const store = createStore({ attachments: [attachment("asset-1", 0)] });
    const submitMessage = vi.fn(() => completedHandle());
    const projectAttachmentTransformations = vi.fn();
    const checkpoint = vi.fn(() => 9);
    const publishSince = vi.fn();
    const cleanupResources = vi.fn(async () => {});
    const materializeRun = vi.fn(async () => cleanupResources);
    const routeAttachments = vi.fn(async () => ({
      content: [
        { type: "text" as const, text: "hello" },
        { type: "image" as const, source: { type: "file" as const, mediaType: "image/png", path: "D:/blobs/asset-1", sizeBytes: 4 } },
      ],
      decisions: [{ assetId: "asset-1", intent: "auto" as const, mediaType: "image/png", route: "native_image" as const }],
    }));
    const executor = new SessionRunExecutor({
      data: store.data,
      attachments: store.attachments,
      goals: store.goals,
      agentPool: {
        configured: true,
        acquireHostedSessionForRun: async function(...args:any[]){return borrowedAgentFixture(await (this.acquireSession as any)(...args), () => (this.close as any)(...args));},
acquireSession: vi.fn(async () => ({
          setModel: vi.fn(),
          submitMessage,
          inspect: () => ({
            tools: [{ name: "ImageToText" }],
            capabilities: capabilitySnapshot("available"),
          }),
        })),
        close: vi.fn(),
      } as any,
      events: { checkpoint, publishSince },
      transcriptProjection: {
        finalizeRunParts: vi.fn(),
        projectAttachmentTransformations,
      },
      resolveCapabilities: vi.fn(async () => ({
        modelCapabilities: { image: "native" as const },
        providerCapabilities: { image: "native" as const, imageMediaTypes: ["image/png"] },
      })),
      routeAttachments,
      attachmentResources: { materializeRun },
      attachmentOcrAvailable: true,
      traceIdForRun: () => "trace-1",
      log: vi.fn(),
    });

    await executor.execute(
      { sessionId: "s1", inputId: "input-1", runId: "run-1" },
      { signal: new AbortController().signal, registerHandle: vi.fn() },
    );

    expect(submitMessage).toHaveBeenCalledWith(
      [
        { type: "text", text: "hello" },
        { type: "image", source: expect.objectContaining({ path: "D:/blobs/asset-1" }) },
      ],
      expect.any(Object),
    );
    expect(routeAttachments).toHaveBeenCalledWith(expect.objectContaining({
      attachmentOcrAvailable: true,
    }));
    expect(projectAttachmentTransformations).toHaveBeenCalledWith(
      expect.objectContaining({ status: "completed" }),
    );
    expect(checkpoint).toHaveBeenCalled();
    expect(publishSince).toHaveBeenCalledWith(9);
    expect(publishSince.mock.invocationCallOrder[0]).toBeLessThan(
      submitMessage.mock.invocationCallOrder[0]!,
    );
    expect(materializeRun).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "s1",
      runId: "run-1",
    }));
    expect(cleanupResources).toHaveBeenCalledOnce();
    expect(store.attachments.acquireAttachmentLeases).toHaveBeenCalledWith(
      expect.objectContaining({
        assetIds: ["asset-1"],
        ownerKind: "session_run",
        ownerId: "run-1",
      }),
    );
    expect(store.attachments.releaseAttachmentLeases).toHaveBeenCalledWith(
      "session_run",
      "run-1",
    );
    expect(store.attachments.acquireAttachmentLeases.mock.invocationCallOrder[0]).toBeLessThan(
      submitMessage.mock.invocationCallOrder[0]!,
    );
  });

  it("settles a blocked attachment run after inspecting and then closes the agent", async () => {
    const store = createStore({ attachments: [attachment("asset-1", 0)] });
    const acquireSession = vi.fn(async () => ({
      setModel: vi.fn(),
      inspect: () => ({ tools: [], capabilities: capabilitySnapshot("disabled") }),
    }));
    const close = vi.fn();
    const projectAttachmentTransformations = vi.fn();
    const executor = new SessionRunExecutor({
      data: store.data,
      attachments: store.attachments,
      goals: store.goals,
      agentPool: { configured: true, acquireHostedSessionForRun:async function(...args:any[]){return borrowedAgentFixture(await (this.acquireSession as any)(...args), () => (this.close as any)(...args));},
acquireSession, close } as any,
      events: { checkpoint: () => 4, publishSince: vi.fn() },
      transcriptProjection: {
        finalizeRunParts: vi.fn(),
        projectAttachmentTransformations,
      },
      resolveCapabilities: vi.fn(async () => ({
        modelCapabilities: { image: "unsupported" as const },
        providerCapabilities: { image: "native" as const, imageMediaTypes: ["image/png"] },
      })),
      routeAttachments: vi.fn(async () => {
        const error = Object.assign(new Error("model does not support image input"), {
          name: "AttachmentRoutingError",
          code: "attachment_model_unsupported",
          retryable: false,
          assetIds: ["asset-1"],
          decisions: [{ assetId: "asset-1", intent: "auto", mediaType: "image/png", route: "blocked", reason: "attachment_model_unsupported" }],
        });
        throw error;
      }),
      traceIdForRun: () => "trace-1",
      log: vi.fn(),
    });

    await executor.execute(
      { sessionId: "s1", inputId: "input-1", runId: "run-1" },
      { signal: new AbortController().signal, registerHandle: vi.fn() },
    );

    expect(acquireSession).toHaveBeenCalledWith("s1");
    expect(close).toHaveBeenCalledWith("s1");
    expect(store.spies.updateRun).toHaveBeenCalledWith("run-1", expect.objectContaining({
      status: "failed",
      metadata: expect.objectContaining({
        attachmentRouting: expect.objectContaining({ code: "attachment_model_unsupported" }),
      }),
    }));
    expect(store.spies.appendEvent).toHaveBeenCalledWith(expect.objectContaining({
      payload: expect.objectContaining({ errorKind: "attachment_model_unsupported" }),
    }));
    expect(projectAttachmentTransformations).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", errorCode: "attachment_model_unsupported" }),
    );
  });

  it("interrupts a run that makes no progress", async () => {
    const store = createStore()
    const handle = hangingHandle()
    const interrupt = handle.interrupt as ReturnType<typeof vi.fn>
    const executor = new SessionRunExecutor({
      data: store.data,
      attachments: store.attachments,
      goals: store.goals,
      agentPool: {
        configured: true,
        acquireHostedSessionForRun: async function(...args:any[]){return borrowedAgentFixture(await (this.acquireSession as any)(...args), () => (this.close as any)(...args));},
acquireSession: async () => ({ setModel: () => {}, submitMessage: () => handle }),
        close: async () => {},
        closeIfStale: async () => {},
      } as any,
      events: { checkpoint: () => 1, publishSince: () => {} },
      transcriptProjection: { finalizeRunParts: () => {} } as any,
      traceIdForRun: () => "trace-1",
      log: () => {},
      stallTimeoutMs: 20,
      stallCheckIntervalMs: 5,
    });

    await executor.execute(
      { sessionId: "s1", inputId: "input-1", runId: "run-1" },
      { signal: new AbortController().signal, registerHandle: async () => {} },
    );

    expect(interrupt).toHaveBeenCalledWith(expect.stringContaining("无进展"));
    expect(store.spies.updateRun).toHaveBeenCalledWith(
      "run-1",
      expect.objectContaining({ metadata: expect.objectContaining({ stalled: true }) }),
    );
  });

  it("keeps a run alive while transcript messages keep updating", async () => {
    const store = createStore();
    store.data.conversations.listMessages = vi.fn(() => [{ updatedAt: Date.now() } as never]);
    const handle = deferredHandle();
    const interrupt = handle.interrupt as ReturnType<typeof vi.fn>;
    const executor = new SessionRunExecutor({
      data: store.data,
      attachments: store.attachments,
      goals: store.goals,
      agentPool: {
        configured: true,
        acquireHostedSessionForRun: async function(...args:any[]){return borrowedAgentFixture(await (this.acquireSession as any)(...args), () => (this.close as any)(...args));},
acquireSession: async () => ({ setModel: () => {}, submitMessage: () => handle }),
        close: async () => {},
        closeIfStale: async () => {},
      } as any,
      events: { checkpoint: () => 1, publishSince: () => {} },
      transcriptProjection: { finalizeRunParts: () => {} } as any,
      traceIdForRun: () => "trace-1",
      log: () => {},
      stallTimeoutMs: 30,
      stallCheckIntervalMs: 5,
    });

    const execution = executor.execute(
      { sessionId: "s1", inputId: "input-1", runId: "run-1" },
      { signal: new AbortController().signal, registerHandle: async () => {} },
    );
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(interrupt).not.toHaveBeenCalled();

    handle.complete();
    await execution;
  });

  it("keeps a run alive while its tool is running without new writes", async () => {
    const store = createStore();
    const updatedAt = Date.now();
    store.data.conversations.listMessages = vi.fn(() => [{ id: "message-1", runId: "run-1", updatedAt } as never]);
    store.data.conversations.listMessageParts = vi.fn(() => [{ messageId: "message-1", type: "tool", status: "running" } as never]);
    const handle = deferredHandle();
    const executor = new SessionRunExecutor({
      data: store.data, attachments: store.attachments, goals: store.goals,
      agentPool: { configured: true, acquireHostedSessionForRun: async function(...args:any[]){return borrowedAgentFixture(await (this.acquireSession as any)(...args), () => (this.close as any)(...args));},
acquireSession: async () => ({ setModel: () => {}, submitMessage: () => handle }), close: async () => {}, closeIfStale: async () => {} } as any,
      events: { checkpoint: () => 1, publishSince: () => {} },
      transcriptProjection: { finalizeRunParts: () => {} } as any,
      traceIdForRun: () => "trace-1", log: () => {},
      stallTimeoutMs: 20, stallCheckIntervalMs: 5,
    });
    const execution = executor.execute(
      { sessionId: "s1", inputId: "input-1", runId: "run-1" },
      { signal: new AbortController().signal, registerHandle: async () => {} },
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(handle.interrupt).not.toHaveBeenCalled();
    handle.complete();
    await execution;
  });

  it("captures the baseline before submit and reviews only a projector-completed run", async () => {
    const store = createStore();
    const run = store.spies.getRun() as { status: string };
    const calls: string[] = [];
    const autoReview = {
      captureBaseline: vi.fn(async () => { calls.push("capture"); }),
      reviewCompletedRun: vi.fn(async () => { calls.push("review"); return {} as never; }),
      settleUnreviewedRun: vi.fn(() => ({} as never)),
    };
    const postRunMaintenance = { run: vi.fn(async () => { calls.push("maintenance"); }) };
    const submitMessage = vi.fn(() => {
      calls.push("submit");
      run.status = "completed";
      return completedHandle();
    });
    const executor = new SessionRunExecutor({
      data: store.data, attachments: store.attachments, goals: store.goals,
      agentPool: { configured: true, acquireHostedSessionForRun: async function(...args:any[]){return borrowedAgentFixture(await (this.acquireSession as any)(...args), () => (this.close as any)(...args));},
acquireSession: async () => ({ setModel: () => {}, submitMessage }), close: async () => {}, closeIfStale: async () => {} } as any,
      events: { checkpoint: () => 1, publishSince: () => {} },
      transcriptProjection: { finalizeRunParts: () => {} } as any,
      traceIdForRun: () => "trace-1", log: () => {},
      autoReview,
      resolveAutoReviewMode: async () => "risk_based",
      postRunMaintenance,
    });

    await executor.execute(
      { sessionId: "s1", inputId: "input-1", runId: "run-1" },
      { signal: new AbortController().signal, registerHandle: async () => {} },
    );

    expect(autoReview.captureBaseline).toHaveBeenCalledWith({
      sessionId: "s1", runId: "run-1", cwd: "/repo", mode: "risk_based",
    });
    expect(calls).toEqual(["capture", "submit", "review", "maintenance"]);
    expect(autoReview.settleUnreviewedRun).not.toHaveBeenCalled();
  });

  it("passes the run signal to the reviewer and settles a non-completed run", async () => {
    const store = createStore();
    const controller = new AbortController();
    const autoReview = {
      captureBaseline: vi.fn(async () => {}),
      reviewCompletedRun: vi.fn(async () => ({} as never)),
      settleUnreviewedRun: vi.fn(() => ({} as never)),
    };
    const executor = new SessionRunExecutor({
      data: store.data, attachments: store.attachments, goals: store.goals,
      agentPool: { configured: true, acquireHostedSessionForRun: async function(...args:any[]){return borrowedAgentFixture(await (this.acquireSession as any)(...args), () => (this.close as any)(...args));},
acquireSession: async () => ({ setModel: () => {}, submitMessage: () => completedHandle() }), close: async () => {}, closeIfStale: async () => {} } as any,
      events: { checkpoint: () => 1, publishSince: () => {} },
      transcriptProjection: { finalizeRunParts: () => {} } as any,
      traceIdForRun: () => "trace-1", log: () => {},
      autoReview,
      resolveAutoReviewMode: async () => "risk_based",
    });

    await executor.execute(
      { sessionId: "s1", inputId: "input-1", runId: "run-1" },
      { signal: controller.signal, registerHandle: async () => {} },
    );

    expect(autoReview.reviewCompletedRun).not.toHaveBeenCalled();
    expect(autoReview.settleUnreviewedRun).toHaveBeenCalledWith({
      sessionId: "s1", runId: "run-1", reason: "parent_run_not_completed",
    });

    // A second run that does complete forwards the run signal to the reviewer.
    const store2 = createStore();
    const run2 = store2.spies.getRun() as { status: string };
    const autoReview2 = {
      captureBaseline: vi.fn(async () => {}),
      reviewCompletedRun: vi.fn(async () => ({} as never)),
      settleUnreviewedRun: vi.fn(() => ({} as never)),
    };
    const executor2 = new SessionRunExecutor({
      data: store2.data, attachments: store2.attachments, goals: store2.goals,
      agentPool: { configured: true, acquireHostedSessionForRun: async function(...args:any[]){return borrowedAgentFixture(await (this.acquireSession as any)(...args), () => (this.close as any)(...args));},
acquireSession: async () => ({ setModel: () => {}, submitMessage: () => { run2.status = "completed"; return completedHandle(); } }), close: async () => {}, closeIfStale: async () => {} } as any,
      events: { checkpoint: () => 1, publishSince: () => {} },
      transcriptProjection: { finalizeRunParts: () => {} } as any,
      traceIdForRun: () => "trace-1", log: () => {},
      autoReview: autoReview2,
      resolveAutoReviewMode: async () => "risk_based",
    });
    await executor2.execute(
      { sessionId: "s1", inputId: "input-1", runId: "run-1" },
      { signal: controller.signal, registerHandle: async () => {} },
    );
    expect(autoReview2.reviewCompletedRun).toHaveBeenCalledWith(
      expect.objectContaining({ signal: controller.signal, runId: "run-1" }),
    );
  });

  it("keeps maintenance, usage refresh, and closeIfStale running when auto review throws", async () => {
    const store = createStore();
    const run = store.spies.getRun() as { status: string };
    const autoReview = {
      captureBaseline: vi.fn(async () => {}),
      reviewCompletedRun: vi.fn(async () => { throw new Error("review exploded"); }),
      settleUnreviewedRun: vi.fn(() => ({} as never)),
    };
    const postRunMaintenance = { run: vi.fn(async () => {}) };
    const refreshContextUsage = vi.fn(async () => {});
    const closeIfStale = vi.fn(async () => {});
    const executor = new SessionRunExecutor({
      data: store.data, attachments: store.attachments, goals: store.goals,
      agentPool: { configured: true, acquireHostedSessionForRun: async function(...args:any[]){return borrowedAgentFixture(await (this.acquireSession as any)(...args), () => (this.close as any)(...args));},
acquireSession: async () => ({ setModel: () => {}, submitMessage: () => { run.status = "completed"; return completedHandle(); } }), close: async () => {}, closeIfStale } as any,
      events: { checkpoint: () => 1, publishSince: () => {} },
      transcriptProjection: { finalizeRunParts: () => {} } as any,
      traceIdForRun: () => "trace-1", log: vi.fn(),
      autoReview,
      resolveAutoReviewMode: async () => "risk_based",
      postRunMaintenance,
      refreshContextUsage,
    });

    await executor.execute(
      { sessionId: "s1", inputId: "input-1", runId: "run-1" },
      { signal: new AbortController().signal, registerHandle: async () => {} },
    );

    expect(postRunMaintenance.run).toHaveBeenCalledWith("s1", "run-1", expect.anything(), undefined);
    expect(refreshContextUsage).toHaveBeenCalled();
    expect(closeIfStale).toHaveBeenCalledWith("s1");
    expect(store.spies.updateRun).not.toHaveBeenCalledWith(
      "run-1",
      expect.objectContaining({ status: "failed" }),
    );
    expect(run.status).toBe("completed");
  });

  it("keeps the watchdog active while a review child is running", async () => {
    const store = createStore();
    const run = store.spies.getRun() as { status: string };
    let releaseReview!: () => void;
    const reviewGate = new Promise<void>((resolve) => { releaseReview = resolve; });
    const autoReview = {
      captureBaseline: vi.fn(async () => {}),
      reviewCompletedRun: vi.fn(async () => { await reviewGate; return {} as never; }),
      settleUnreviewedRun: vi.fn(() => ({} as never)),
    };
    store.data.runs.listSessionTasks = vi.fn(() => [
      { childSessionId: "child-session", status: "running", updatedAt: Date.now() } as never,
    ]);
    const handle = deferredHandle();
    const executor = new SessionRunExecutor({
      data: store.data, attachments: store.attachments, goals: store.goals,
      agentPool: { configured: true, acquireHostedSessionForRun: async function(...args:any[]){return borrowedAgentFixture(await (this.acquireSession as any)(...args), () => (this.close as any)(...args));},
acquireSession: async () => ({ setModel: () => {}, submitMessage: () => { run.status = "completed"; return handle; } }), close: async () => {}, closeIfStale: async () => {} } as any,
      events: { checkpoint: () => 1, publishSince: () => {} },
      transcriptProjection: { finalizeRunParts: () => {} } as any,
      traceIdForRun: () => "trace-1", log: () => {},
      autoReview,
      resolveAutoReviewMode: async () => "risk_based",
      stallTimeoutMs: 20,
      stallCheckIntervalMs: 5,
    });

    const execution = executor.execute(
      { sessionId: "s1", inputId: "input-1", runId: "run-1" },
      { signal: new AbortController().signal, registerHandle: async () => {} },
    );
    handle.complete();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(handle.interrupt).not.toHaveBeenCalled();
    releaseReview();
    await execution;
  });
});

function capabilitySnapshot(
  imageToText: "available" | "disabled",
): AgentCapabilitySnapshot {
  const disabled = { status: "disabled" } as const;
  return {
    terminal: disabled,
    backgroundShell: disabled,
    jobs: disabled,
    attachments: disabled,
    memory: disabled,
    childEnvironment: disabled,
    workflowRepository: disabled,
    imageToText: imageToText === "available"
      ? { status: "available", source: "override" }
      : disabled,
    schedules: disabled,
  };
}

function autoSelectionFixture(pluginId: string | null = "office") {
  const candidates = pluginId === null ? [] : ["office", "knowledge"].map(pluginId => ({ pluginId,
    displayName: pluginId, description: pluginId, version: "1", behaviorDigest: `${pluginId}-digest` }));
  const store = createStore({ metadata: { pluginScope: { scopeVersion: 2, source: "auto",
    pluginIds: candidates.map(candidate => candidate.pluginId), candidates } } });
  const controller = new AbortController();
  const registry = new ToolRegistry();
  for (const [name, owner] of [["Public", undefined], ["Office", "office"], ["Knowledge", "knowledge"]] as const) {
    registry.register({ name, description: name, inputSchema: {}, execute: async () => ({ content: [] }) }, owner ? { kind: "plugin", id: owner } : { kind: "builtin" });
  }
  let requests = 0;
  const preparationFailures = new Set<string>();
  const observed: unknown[][] = [];
  const release = vi.fn();
  const close = vi.fn(async () => {});
  const waitForPluginMcp = vi.fn(async (_ids: readonly string[], _signal: AbortSignal) => {});
  const createView = vi.fn((id?: string | readonly string[]) => createRunCapabilityView({ toolRegistry: registry,
    pluginIds: new Set(["office", "knowledge"]),
    pluginPreparationErrors: new Map([...preparationFailures].map(pluginId => [pluginId, [`prepare failed: ${pluginId}`]])),
  }, id));
  const executor = new SessionRunExecutor({
    data: store.data, attachments: store.attachments, goals: store.goals,
    agentPool: { configured: true, acquireHostedSessionForRun: async function(...args:any[]){
      const hosted = borrowedAgentFixture(await (this.acquireSession as any)(...args), () => (this.close as any)(...args));
      if (hosted.host) hosted.host.plugins.waitForPluginMcp = waitForPluginMcp;
      return { ...hosted, release };
    },
acquireSession: async () => ({
      getHistory: () => [],
      getPluginCandidates: () => candidates,
      validatePluginScope: async () => {},
      selectPluginForRun: async () => { requests++; return { pluginId, reason: pluginId ? "matched" : "no_match", version: "1", behaviorDigest: "digest" }; },
      createRunCapabilityView: createView,
      submitMessage: (_content: unknown, options: any) => { observed.push([[...options.preparation.fixtureView.pluginIds], ...options.preparation.fixtureView.tools.keys()]); return completedHandle(); },
    }), close, closeIfStale: async () => {} } as any,
    events: { checkpoint: () => 1, publishSince: () => {} },
    transcriptProjection: { finalizeRunParts: () => {} } as any, traceIdForRun: () => "trace-1", log: () => {},
  });
  return { store, controller, observed, preparationFailures, waitForPluginMcp, createView, release, close, get requests() { return requests; },
    execute: () => executor.execute({ sessionId: "s1", inputId: "input-1", runId: "run-1" }, { signal: controller.signal, registerHandle: async () => {} }) };
}

function createStore(options: {
  attachments?: ReturnType<typeof attachment>[];
  metadata?: Record<string, unknown>;
  items?: Array<{ type: "text"; text: string } | { type: "skill"; name: string; path: string }>;
} = {}) {
  const run = { id: "run-1", sessionId: "s1", inputId: "input-1", status: "pending" };
  const getSession = vi.fn(() => ({
    id: "s1",
    cwd: "/repo",
    model: "gpt-test",
    metadata: { runtime: { model: "gpt-test" } },
  }));
  const getInput = vi.fn(() => ({
    id: "input-1",
    sessionId: "s1",
    content: "hello",
    items: options.items ?? [{ type: "text", text: "hello" }],
    attachments: options.attachments ?? [],
    delivery: "queue",
    metadata: options.metadata ?? { requestedBy: "test", traceId: "trace-1" },
  }));
  const getRun = vi.fn(() => run);
  const appendEvent = vi.fn();
  const updateRun = vi.fn((id, update) => Object.assign(run, update, { id, metadata: { ...(run as any).metadata, ...update.metadata } }));
  const data = {
    transaction: <T>(work: () => T) => work(),
    sessions: { get: getSession },
    conversations: {
      getInput,
      listMessages: vi.fn(() => []),
      listMessageParts: vi.fn(() => []),
      appendEvent,
    },
    conversationTransactions: {
      settleActiveRunAttempts: vi.fn(),
    },
    runs: { getRun, updateRun, listSessionTasks: vi.fn(() => []) },
    permissions: { list: vi.fn(() => []) },
  } satisfies SessionRunExecutorContext["data"];
  const attachments = {
      acquireAttachmentLeases: vi.fn(() => []),
      renewAttachmentLeases: vi.fn(() => 1),
      releaseAttachmentLeases: vi.fn(() => 1),
  } satisfies SessionRunExecutorContext["attachments"];
  return {
    data,
    attachments,
    goals: { getGoal: vi.fn() } satisfies SessionRunExecutorContext["goals"],
    spies: { getSession, getInput, getRun, appendEvent, updateRun },
  };
}

function attachment(assetId: string, seq: number) {
  return {
    id: `ref-${assetId}`,
    sessionId: "s1",
    inputId: "input-1",
    assetId,
    seq,
    intent: "auto" as const,
    displayName: `${assetId}.png`,
    mediaType: "image/png",
    sizeBytes: 4,
    metadata: {},
    createdAt: 1,
  };
}

function hangingHandle(): AgentRunHandle {
  let rejectResult!: (error: unknown) => void;
  const result = new Promise<never>((_, reject) => {
    rejectResult = reject;
  });
  return {
    id: "run-1",
    inputId: "input-1",
    sessionId: "s1",
    traceId: "trace-1",
    started: Promise.resolve({ sessionId: "s1", inputId: "input-1", runId: "run-1" }),
    result,
    steer: vi.fn(),
    interrupt: vi.fn(async (reason?: string) => {
      rejectResult(new Error(reason ?? "Run interrupted"));
    }),
  } as unknown as AgentRunHandle;
}

function deferredHandle(): AgentRunHandle & { complete: () => void } {
  let resolveResult!: (value: unknown) => void;
  const result = new Promise<never>((resolve) => {
    resolveResult = resolve as (value: unknown) => void;
  });
  return {
    id: "run-1",
    inputId: "input-1",
    sessionId: "s1",
    traceId: "trace-1",
    started: Promise.resolve({ sessionId: "s1", inputId: "input-1", runId: "run-1" }),
    result,
    steer: vi.fn(),
    interrupt: vi.fn(async () => {}),
    complete: () =>
      resolveResult({
        status: "completed",
        output: "ok",
        history: [],
        usage: { inputTokens: 0, outputTokens: 0 },
      }),
  } as unknown as AgentRunHandle & { complete: () => void };
}

function completedHandle(): AgentRunHandle {
  return {
    id: "run-1",
    inputId: "input-1",
    sessionId: "s1",
    traceId: "trace-1",
    started: Promise.resolve({ sessionId: "s1", inputId: "input-1", runId: "run-1" }),
    result: Promise.resolve({
      status: "completed",
      output: "ok",
      history: [],
      usage: { inputTokens: 0, outputTokens: 0 },
    }),
    steer: vi.fn(),
    interrupt: vi.fn(),
  };
}
