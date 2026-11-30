import { describe, expect, it, vi } from "vitest";
import type { SessionInputRecord, SessionMessagePartRecord, SessionMessageRecord, SessionRunRecord } from "@vykor/domain-contracts/sessions";
import {
  RunControlService,
  type RunControlServiceOptions,
} from "../run-control-service.js";

async function promoteQueuedRun(service: RunControlService, ...args: Parameters<RunControlService["prepareQueuedRunPromotion"]>) {
  const result = await service.prepareQueuedRunPromotion(...args);
  return result && ("completion" in result ? result.completion : result);
}

function createMockControlOptions() {
  const sessions = new Map<string, any>();
  const runs = new Map<string, SessionRunRecord>();
  const inputs = new Map<string, SessionInputRecord>();
  const messages = new Map<string, SessionMessageRecord[]>();
  const messageParts = new Map<string, SessionMessagePartRecord[]>();

  const activeRuns = new Map<string, string>();
  const queuedRuns = new Map<string, string[]>();

  const options: RunControlServiceOptions = {
    durableSessions: {
      getSession: vi.fn((id: string) => sessions.get(id)),
      listSessions: vi.fn((opts?: any) => {
        return [...sessions.values()].filter((s) => {
          if (opts?.cwd && s.cwd !== opts.cwd) return false;
          if (!opts?.includeArchived && s.status === "archived") return false;
          return true;
        });
      }),
    },
    durableRuns: {
      getRun: vi.fn((id: string) => runs.get(id)),
      updateRun: vi.fn((id: string, update: any) => {
        const run = Object.assign(runs.get(id) ?? {}, update);
        runs.set(id, run);
        return run;
      }),
      listRuns: vi.fn((sessionId: string) =>
        [...runs.values()].filter((r) => r.sessionId === sessionId),
      ),
      appendEvent: vi.fn(),
      transaction: (work) => work(),
    },
    durableInputs: {
      getInput: vi.fn((id: string) => inputs.get(id)),
      listMessages: vi.fn((sessionId: string) => messages.get(sessionId) ?? []),
      listMessageParts: vi.fn((sessionId: string, opts?: any) => {
        const parts = messageParts.get(sessionId) ?? [];
        return opts?.messageId ? parts.filter((p) => p.messageId === opts.messageId) : parts;
      }),
    },
    runtime: {
      activeRunId: vi.fn((sessionId: string) => activeRuns.get(sessionId)),
      queuedRunIds: vi.fn((sessionId: string) => queuedRuns.get(sessionId) ?? []),
      hasWork: vi.fn((sessionId: string) =>
        Boolean(activeRuns.get(sessionId) || (queuedRuns.get(sessionId)?.length ?? 0) > 0),
      ),
      sessionIds: vi.fn(() => [...new Set([...activeRuns.keys(), ...queuedRuns.keys()])]),
      interruptSession: vi.fn((sessionId: string) => {
        const active = activeRuns.get(sessionId);
        const queued = queuedRuns.get(sessionId) ?? [];
        activeRuns.delete(sessionId);
        queuedRuns.delete(sessionId);
        return { activeRunId: active, queuedRunIds: queued, interrupted: Boolean(active || queued.length) };
      }),
      interruptRun: vi.fn((sessionId: string, runId: string) => {
        const active = activeRuns.get(sessionId) === runId ? runId : undefined;
        if (active) activeRuns.delete(sessionId);
        const queued = queuedRuns.get(sessionId) ?? [];
        const remainingQueued = queued.filter((id) => id !== runId);
        queuedRuns.set(sessionId, remainingQueued);
        const wasQueued = queued.includes(runId);
        return {
          activeRunId: active,
          queuedRunIds: wasQueued ? [runId] : [],
          interrupted: Boolean(active || wasQueued),
        };
      }),
      interruptQueuedRun: vi.fn((sessionId: string, runId: string) => {
        const queued = queuedRuns.get(sessionId) ?? [];
        queuedRuns.set(sessionId, queued.filter((id) => id !== runId));
        return { queuedRunIds: queued.includes(runId) ? [runId] : [] };
      }),
      promoteQueuedRun: vi.fn((sessionId: string, queuedRunId: string, expectedActiveRunId: string) => {
        const queued = queuedRuns.get(sessionId) ?? [];
        if (!queued.includes(queuedRunId)) return { promoted: false, delivery: Promise.resolve({} as any) };
        queuedRuns.set(sessionId, queued.filter((id) => id !== queuedRunId));
        return {
          promoted: true,
          delivery: Promise.resolve({ sessionId, inputId: "inp-1", runId: expectedActiveRunId }),
        };
      }),
      waitForRun: vi.fn(async () => {}),
      waitForRuns: vi.fn(async () => {}),
    },
    events: {
      checkpoint: vi.fn(() => 1),
      publishSince: vi.fn(),
    },
  };

  return {
    options,
    sessions,
    runs,
    inputs,
    messages,
    messageParts,
    activeRuns,
    queuedRuns,
  };
}

describe("RunControlService", () => {
  it.each(["session", "active", "queued"] as const)("retains recoverable promotion state only when stopping the target from %s", (scope) => {
    const { options, runs, activeRuns, queuedRuns, inputs } = createMockControlOptions();
    const promotion = { kind: "steering", queuedRunId: "r-q", inputId: "i-q", activeRunId: "r-active" };
    runs.set("r-active", { id: "r-active", sessionId: "s1", status: "running", metadata: {}, createdAt: 1, updatedAt: 1 });
    runs.set("r-q", { id: "r-q", sessionId: "s1", inputId: "i-q", status: "pending", metadata: { promotion }, createdAt: 2, updatedAt: 2 });
    activeRuns.set("s1", "r-active");
    queuedRuns.set("s1", ["r-q"]);
    inputs.set("i-q", { id: "i-q", sessionId: "s1", seq: 1, content: "keep my follow-up", delivery: "queue", items: [{ type: "text", text: "keep my follow-up" }], attachments: [], metadata: {}, createdAt: 2 });
    const service = new RunControlService(options);
    if (scope === "session") service.interruptSession("s1");
    else if (scope === "active") {
      vi.mocked(options.runtime.interruptRun).mockReturnValueOnce({ activeRunId: "r-active", queuedRunIds: ["r-q"], interrupted: true });
      service.interruptRun("s1", "r-active");
    } else service.interruptQueuedRun("s1", "r-q");

    expect(runs.get("r-q")).toMatchObject({ status: "interrupted", metadata: {
      promotion: { ...promotion, kind: scope === "queued" ? "steering" : "failed" },
    } });
    expect(inputs.get("i-q")?.content).toBe("keep my follow-up");
  });

  it.each(["session", "run"] as const)("still interrupts the %s when saving the Goal pause fails", (scope) => {
    const { options, runs, activeRuns } = createMockControlOptions();
    activeRuns.set("s1", "r1");
    runs.set("r1", { id: "r1", sessionId: "s1", status: "running", createdAt: 1, updatedAt: 1,
      metadata: { goalId: "g", goalObjectiveVersion: 1 } });
    options.goals = {
      getGoal: () => ({ id: "g", sessionId: "s1", objectiveVersion: 1, revision: 1, status: "active" } as any),
      updateGoal: () => { throw new Error("pause storage unavailable"); },
    };
    const service = new RunControlService(options);
    expect(() => scope === "session" ? service.interruptSession("s1") : service.interruptRun("s1", "r1"))
      .toThrow("目标暂停未保存");
    expect(scope === "session" ? options.runtime.interruptSession : options.runtime.interruptRun).toHaveBeenCalled();
    expect(activeRuns.has("s1")).toBe(false);
  });

  it("stops precise descendant Runs after the root finished, and refuses incomplete cleanup", async () => {
    const { options, runs } = createMockControlOptions();
    options.goals = { getGoal: () => ({ id: "g", sessionId: "s1", objectiveVersion: 1 } as any) };
    options.durableRuns.listGoalRuns = (id, version) => [...runs.values()]
      .filter(run => run.metadata.goalId === id && run.metadata.goalObjectiveVersion === version);
    const child: SessionRunRecord = { id: "child-run", sessionId: "child", status: "running", createdAt: 1, updatedAt: 1,
      metadata: { goalId: "g", goalObjectiveVersion: 1, parentRunId: "finished-root" } };
    runs.set(child.id, child);
    const interruptRun = vi.fn(async () => false);
    options.children = { interruptRun };
    const service = new RunControlService(options);
    await expect(service.stopGoalChildren("s1", "g", 1, "edited")).rejects.toThrow("尚未停止");
    expect(runs.get(child.id)?.status).toBe("running");
    interruptRun.mockImplementation(async () => { child.status = "interrupted"; return true; });
    await service.stopGoalChildren("s1", "g", 1, "edited");
    expect(interruptRun).toHaveBeenLastCalledWith("child", "child-run", "edited");
    await expect(service.stopGoalChildren("wrong", "g", 1, "edited")).rejects.toThrow("归属");
  });
  it("waits for the original child stop confirmation even when its terminal save still lags", async () => {
    const { options, runs } = createMockControlOptions();
    options.goals = { getGoal: () => ({ id: "g", sessionId: "s1", objectiveVersion: 1 } as any) };
    const child: SessionRunRecord = { id: "child-run", sessionId: "child", status: "running", createdAt: 1, updatedAt: 1, metadata: { goalId: "g", goalObjectiveVersion: 1, parentRunId: "root" } };
    runs.set(child.id, child);
    options.durableRuns.listGoalRuns = () => [child];
    let confirm!: () => void, done = false;
    options.children = { interruptRun: async () => true, waitRun: async () => new Promise<void>(resolve => { confirm = resolve; }) };
    const waiting = new RunControlService(options).stopGoalChildren("s1", "g", 1, "stop").then(() => { done = true; });
    await vi.waitFor(() => expect(confirm).toBeTypeOf("function"));
    expect(done).toBe(false);
    confirm(); await waiting;
    expect(done).toBe(true);
    expect(child.status).toBe("running");
  });

  it("queries activeRunId, queuedRunIds and hasWork correctly", () => {
    const { options, activeRuns, queuedRuns } = createMockControlOptions();
    activeRuns.set("s1", "r-active");
    queuedRuns.set("s1", ["r-q1", "r-q2"]);

    const service = new RunControlService(options);

    expect(service.activeRunId("s1")).toBe("r-active");
    expect(service.queuedRunIds("s1")).toEqual(["r-q1", "r-q2"]);
    expect(service.hasWork("s1")).toBe(true);
    expect(service.hasWork("s2")).toBe(false);
  });

  it("checks hasUserWork distinguishing user work from goal continuation runs", () => {
    const { options, runs } = createMockControlOptions();
    runs.set("r1", {
      id: "r1",
      sessionId: "s1",
      status: "running",
      createdAt: 1,
      updatedAt: 1,
      metadata: { goalRunKind: "continuation" },
    });
    const service = new RunControlService(options);

    expect(service.hasUserWork("s1")).toBe(false);

    runs.set("r2", {
      id: "r2",
      sessionId: "s1",
      status: "pending",
      createdAt: 1,
      updatedAt: 1,
      metadata: { goalRunKind: "user" },
    });
    expect(service.hasUserWork("s1")).toBe(true);
  });

  it("checks hasActiveRunsForCwd across sessions matching cwd", () => {
    const { options, sessions, activeRuns } = createMockControlOptions();
    sessions.set("s1", { id: "s1", cwd: "/project/a", status: "open" });
    sessions.set("s2", { id: "s2", cwd: "/project/b", status: "open" });
    activeRuns.set("s1", "r1");

    const service = new RunControlService(options);

    expect(service.hasActiveRunsForCwd("/project/a")).toBe(true);
    expect(service.hasActiveRunsForCwd("/project/b")).toBe(false);
  });

  it("interrupts session, updates queued runs to interrupted, and appends event", () => {
    const { options, runs, activeRuns, queuedRuns } = createMockControlOptions();
    activeRuns.set("s1", "r-act");
    queuedRuns.set("s1", ["r-q1"]);
    runs.set("r-act", { id: "r-act", sessionId: "s1", status: "running", metadata: {}, createdAt: 1, updatedAt: 1 });
    runs.set("r-q1", { id: "r-q1", sessionId: "s1", status: "pending", metadata: {}, createdAt: 1, updatedAt: 1 });

    const service = new RunControlService(options);
    const result = service.interruptSession("s1", "User cancelled");

    expect(result.interrupted).toBe(true);
    expect(options.durableRuns.updateRun).toHaveBeenCalledWith("r-q1", {
      status: "interrupted",
      error: "User cancelled",
    });
    expect(options.durableRuns.appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "session.run.interrupt_requested",
        sessionId: "s1",
        payload: expect.objectContaining({ reason: "User cancelled" }),
      }),
    );
    expect(options.events.publishSince).toHaveBeenCalled();
  });

  it("interrupts single run scoped to targeted runId", () => {
    const { options, runs, activeRuns, queuedRuns } = createMockControlOptions();
    activeRuns.set("s1", "r-act");
    queuedRuns.set("s1", ["r-q1", "r-q2"]);
    runs.set("r-q1", { id: "r-q1", sessionId: "s1", status: "pending", metadata: {}, createdAt: 1, updatedAt: 1 });

    const service = new RunControlService(options);
    const result = service.interruptRun("s1", "r-q1", "Stop q1");

    expect(result.interrupted).toBe(true);
    expect(options.durableRuns.updateRun).toHaveBeenCalledWith("r-q1", {
      status: "interrupted",
      error: "Stop q1",
    });
  });

  it("interrupts queued run specifically", () => {
    const { options, runs, queuedRuns } = createMockControlOptions();
    queuedRuns.set("s1", ["r-q1"]);
    runs.set("r-q1", { id: "r-q1", sessionId: "s1", status: "pending", metadata: {}, createdAt: 1, updatedAt: 1 });

    const service = new RunControlService(options);
    const result = service.interruptQueuedRun("s1", "r-q1", "Cancel queued");

    expect(result.queuedRunIds).toContain("r-q1");
    expect(options.durableRuns.updateRun).toHaveBeenCalledWith("r-q1", {
      status: "interrupted",
      error: "Cancel queued",
    });
  });

  it("cancels goal runs matching goalId", () => {
    const { options, runs, activeRuns, queuedRuns } = createMockControlOptions();
    runs.set("gr1", {
      id: "gr1",
      sessionId: "s1",
      status: "pending",
      metadata: { goalId: "g1", goalRunKind: "continuation" },
      createdAt: 1,
      updatedAt: 1,
    });
    queuedRuns.set("s1", ["gr1"]);
    const markGoalContinuation = vi.fn();
    options.goals = { markGoalContinuation };

    const service = new RunControlService(options);
    const cancelled = service.cancelGoalRuns("s1", "g1", "User cancelled goal");

    expect(cancelled).toEqual(["gr1"]);
    expect(markGoalContinuation).toHaveBeenCalledWith("gr1", "cancelled");
  });

  it("reserves the promoted Run until the runtime reports it applied", async () => {
    const { options, sessions, runs, inputs, activeRuns, queuedRuns } = createMockControlOptions();
    sessions.set("s1", { id: "s1", cwd: "/project", status: "open" });
    inputs.set("inp-1", {
      id: "inp-1",
      sessionId: "s1",
      items: [{ type: "text", text: "steer queued" }],
      delivery: "queue",
      attachments: [],
      metadata: {},
      createdAt: 1,
    } as any);
    runs.set("r-q1", {
      id: "r-q1",
      sessionId: "s1",
      inputId: "inp-1",
      status: "pending",
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    });
    runs.set("r-act", {
      id: "r-act",
      sessionId: "s1",
      status: "running",
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    });
    activeRuns.set("s1", "r-act");
    queuedRuns.set("s1", ["r-q1"]);

    const service = new RunControlService(options);
    const promoted = await promoteQueuedRun(service, "s1", "inp-1", "r-q1", "r-act");

    expect(promoted).toBeDefined();
    expect(promoted?.queued_run.status).toBe("pending");
    expect(options.durableRuns.updateRun).toHaveBeenCalledWith("r-q1", {
      metadata: { promotion: { kind: "steering", queuedRunId: "r-q1", inputId: "inp-1", activeRunId: "r-act" } },
    });
  });

  it("rejects attachment promotion directly without touching runtime", async () => {
    const { options, sessions, runs, inputs, activeRuns, queuedRuns } = createMockControlOptions();
    sessions.set("s1", { id: "s1", cwd: "/project", status: "open" });
    inputs.set("inp-1", { id: "inp-1", sessionId: "s1", items: [], delivery: "queue", attachments: [{ assetId: "a1" }], metadata: {}, createdAt: 1 } as any);
    runs.set("r-q1", { id: "r-q1", sessionId: "s1", inputId: "inp-1", status: "pending", metadata: {}, createdAt: 1, updatedAt: 1 });
    runs.set("r-act", { id: "r-act", sessionId: "s1", status: "running", metadata: {}, createdAt: 1, updatedAt: 1 });
    activeRuns.set("s1", "r-act"); queuedRuns.set("s1", ["r-q1"]);

    await expect(promoteQueuedRun(new RunControlService(options), "s1", "inp-1", "r-q1", "r-act"))
      .rejects.toThrow("attachment_structured_steer_unsupported");
    expect(options.runtime.promoteQueuedRun).not.toHaveBeenCalled();
  });

  it("keeps prompts with an explicit completion check queued when promotion is requested", async () => {
    const { options, runs, inputs, activeRuns, queuedRuns } = createMockControlOptions();
    const content = "验收命令：pnpm test\r\n修复问题";
    inputs.set("inp-1", { id: "inp-1", sessionId: "s1", seq: 1, content, items: [{ type: "text", text: content }],
      delivery: "queue", attachments: [], metadata: {}, createdAt: 1 });
    runs.set("r-q1", { id: "r-q1", sessionId: "s1", inputId: "inp-1", status: "pending", metadata: {}, createdAt: 1, updatedAt: 1 });
    runs.set("r-act", { id: "r-act", sessionId: "s1", status: "running", metadata: {}, createdAt: 1, updatedAt: 1 });
    activeRuns.set("s1", "r-act"); queuedRuns.set("s1", ["r-q1"]);

    await expect(promoteQueuedRun(new RunControlService(options), "s1", "inp-1", "r-q1", "r-act"))
      .rejects.toMatchObject({ status: 409, message: expect.stringContaining("请选择排队") });
    expect(options.runtime.promoteQueuedRun).not.toHaveBeenCalled();
    expect(options.durableRuns.updateRun).not.toHaveBeenCalled();
    expect(queuedRuns.get("s1")).toEqual(["r-q1"]);
  });

  it.each(["P", "Q", undefined])("only promotes an inherited plugin prompt into the same plugin run (%s)", async activePluginId => {
    const { options, runs, inputs, activeRuns, queuedRuns } = createMockControlOptions();
    inputs.set("inp-1", { id: "inp-1", sessionId: "s1", items: [{ type: "text", text: "continue" }],
      delivery: "queue", attachments: [], metadata: { pluginId: "P" }, createdAt: 1 } as any);
    runs.set("r-q1", { id: "r-q1", sessionId: "s1", inputId: "inp-1", status: "pending", metadata: { pluginId: "P" }, createdAt: 1, updatedAt: 1 });
    runs.set("r-act", { id: "r-act", sessionId: "s1", status: "running", metadata: { pluginId: activePluginId }, createdAt: 1, updatedAt: 1 });
    activeRuns.set("s1", "r-act"); queuedRuns.set("s1", ["r-q1"]);
    const result = promoteQueuedRun(new RunControlService(options), "s1", "inp-1", "r-q1", "r-act");
    if (activePluginId === "P") {
      await expect(result).resolves.toMatchObject({ active_run: { id: "r-act" } });
      expect(options.runtime.promoteQueuedRun).toHaveBeenCalledOnce();
    } else {
      await expect(result).rejects.toThrow("session_capability_requires_queued_run");
      expect(options.runtime.promoteQueuedRun).not.toHaveBeenCalled();
    }
  });

  it.each([
    { name: "legacy pending input without a captured scope", allowed: false },
    { name: "explicit capability", items: [{ type: "capability", kind: "plugin", pluginId: "P" }], allowed: false },
    { name: "explicit skill", items: [{ type: "skill", name: "write", source: "plugin", pluginId: "P" }], allowed: false },
    { name: "resolved different plugin", selection: { status: "resolved", pluginId: "Q" }, allowed: false },
    { name: "resolved no plugin", selection: { status: "resolved", pluginId: null }, allowed: false },
    { name: "disabled plugins", disabled: true, allowed: false },
    { name: "manual active run", source: "inherited", allowed: false },
  ])("promotes $name into an automatic Run only when the current scope can be inherited", async scenario => {
    const { options, sessions, runs, inputs, activeRuns, queuedRuns } = createMockControlOptions();
    sessions.set("s1", { id: "s1", cwd: "/project", metadata: { runtime: { pluginsEnabled: !scenario.disabled } } });
    inputs.set("inp-1", { id: "inp-1", sessionId: "s1", items: scenario.items ?? [{ type: "text", text: "continue" }],
      delivery: "queue", attachments: [], metadata: {}, createdAt: 1 } as any);
    runs.set("r-q1", { id: "r-q1", sessionId: "s1", inputId: "inp-1", status: "pending",
      metadata: scenario.selection ? { pluginSelection: scenario.selection } : {}, createdAt: 1, updatedAt: 1 });
    runs.set("r-act", { id: "r-act", sessionId: "s1", status: "running", metadata: { pluginId: "P",
      pluginSelection: { status: "resolved", source: scenario.source ?? "auto", pluginId: "P" } }, createdAt: 1, updatedAt: 1 });
    activeRuns.set("s1", "r-act"); queuedRuns.set("s1", ["r-q1"]);
    const result = promoteQueuedRun(new RunControlService(options), "s1", "inp-1", "r-q1", "r-act");
    if (scenario.allowed) {
      await expect(result).resolves.toMatchObject({ active_run: { id: "r-act", metadata: { pluginId: "P" } } });
      expect(options.runtime.promoteQueuedRun).toHaveBeenCalledOnce();
      expect(inputs.get("inp-1")?.metadata).not.toHaveProperty("pluginId");
    } else {
      await expect(result).rejects.toThrow("session_capability_requires_queued_run");
      expect(options.runtime.promoteQueuedRun).not.toHaveBeenCalled();
    }
  });

  it.each([false, true])("checks the primary Input scope before an active Run resolves (same scope: %s)", async sameScope => {
    const { options, sessions, runs, inputs, activeRuns, queuedRuns } = createMockControlOptions();
    const scope = { scopeVersion: 2, source: "auto", pluginIds: ["P", "Q"], candidates: ["P", "Q"].map(pluginId => ({
      pluginId, displayName: pluginId, description: pluginId, version: "1", behaviorDigest: `${pluginId}-digest`,
    })) };
    sessions.set("s1", { id: "s1", cwd: "/project", metadata: {} });
    inputs.set("inp-active", { id: "inp-active", sessionId: "s1", metadata: { pluginScope: scope } } as any);
    inputs.set("inp-1", { id: "inp-1", sessionId: "s1", items: [{ type: "text", text: "continue" }],
      delivery: "queue", attachments: [], metadata: { pluginScope: sameScope ? scope : {
        scopeVersion: 2, source: "none", pluginIds: [], candidates: [],
      } }, createdAt: 1 } as any);
    runs.set("r-q1", { id: "r-q1", sessionId: "s1", inputId: "inp-1", status: "pending", metadata: {}, createdAt: 1, updatedAt: 1 });
    runs.set("r-act", { id: "r-act", sessionId: "s1", inputId: "inp-active", status: "pending", metadata: {}, createdAt: 1, updatedAt: 1 });
    activeRuns.set("s1", "r-act"); queuedRuns.set("s1", ["r-q1"]);
    const result = promoteQueuedRun(new RunControlService(options), "s1", "inp-1", "r-q1", "r-act");
    if (sameScope) await expect(result).resolves.toMatchObject({ active_run: { id: "r-act" } });
    else await expect(result).rejects.toThrow("session_capability_requires_queued_run");
  });

  it.each([
    { name: "same automatic scope", queuedIds: ["P", "Q"], allowed: true },
    { name: "narrower captured scope", queuedIds: ["P"], allowed: false },
    { name: "wider captured scope", queuedIds: ["P", "Q", "R"], allowed: false },
    { name: "disabled automatic scope", queuedIds: ["P", "Q"], disabled: true, allowed: false },
    { name: "changed plugin identity", queuedIds: ["P", "Q"], changed: true, allowed: false },
    { name: "manual plugin scope", queuedIds: ["P", "Q"], manual: true, allowed: false },
    { name: "changed single-plugin snapshot into manual Run", queuedIds: ["P"], activeIds: ["P"], activeSource: "inherited", changed: true, allowed: false },
  ])("only promotes compatible multi-plugin scopes: $name", async scenario => {
    const { options, sessions, runs, inputs, activeRuns, queuedRuns } = createMockControlOptions();
    const candidates = (ids: string[], changed = false) => ids.map(pluginId => ({ pluginId,
      displayName: pluginId, description: pluginId, version: changed ? "2" : "1", behaviorDigest: `${pluginId}-digest` }));
    sessions.set("s1", { id: "s1", cwd: "/project", metadata: { runtime: { pluginsEnabled: !scenario.disabled } } });
    inputs.set("inp-1", { id: "inp-1", sessionId: "s1", items: [{ type: "text", text: "continue" }],
      delivery: "queue", attachments: [], metadata: scenario.manual ? { pluginId: "P" } : { pluginScope: {
        scopeVersion: 2, source: "auto", pluginIds: scenario.queuedIds, candidates: candidates(scenario.queuedIds, scenario.changed),
      } }, createdAt: 1 } as any);
    runs.set("r-q1", { id: "r-q1", sessionId: "s1", inputId: "inp-1", status: "pending", metadata: {}, createdAt: 1, updatedAt: 1 });
    runs.set("r-act", { id: "r-act", sessionId: "s1", status: "running", metadata: { pluginSelection: {
      status: "resolved", source: scenario.activeSource ?? "auto", scopeVersion: 2, pluginId: scenario.activeSource ? "P" : null,
      pluginIds: scenario.activeIds ?? ["P", "Q"], candidates: candidates(scenario.activeIds ?? ["P", "Q"]),
    } }, createdAt: 1, updatedAt: 1 });
    activeRuns.set("s1", "r-act"); queuedRuns.set("s1", ["r-q1"]);
    const result = promoteQueuedRun(new RunControlService(options), "s1", "inp-1", "r-q1", "r-act");
    if (scenario.allowed) await expect(result).resolves.toMatchObject({ active_run: { id: "r-act" } });
    else await expect(result).rejects.toThrow("session_capability_requires_queued_run");
  });

  it("returns an already promoted queued run idempotently", async () => {
    const { options, runs, inputs } = createMockControlOptions();
    inputs.set("inp-1", { id: "inp-1", sessionId: "s1", items: [], delivery: "queue", attachments: [], metadata: {}, createdAt: 1 } as any);
    runs.set("r-act", { id: "r-act", sessionId: "s1", status: "completed", metadata: {}, createdAt: 1, updatedAt: 1 });
    runs.set("r-q1", { id: "r-q1", sessionId: "s1", inputId: "inp-1", status: "interrupted", metadata: { promotion: { kind: "steered", inputId: "inp-1", activeRunId: "r-act" } }, createdAt: 1, updatedAt: 1 });

    await expect(promoteQueuedRun(new RunControlService(options), "s1", "inp-1", "r-q1", "r-act"))
      .resolves.toEqual({ input: inputs.get("inp-1"), queued_run: runs.get("r-q1"), active_run: runs.get("r-act") });
    expect(options.runtime.promoteQueuedRun).not.toHaveBeenCalled();
  });

  it("keeps repeated interrupts idempotent after the first durable transition", () => {
    const { options, runs, queuedRuns } = createMockControlOptions();
    queuedRuns.set("s1", ["r-q1"]);
    runs.set("r-q1", { id: "r-q1", sessionId: "s1", status: "pending", metadata: {}, createdAt: 1, updatedAt: 1 });
    const service = new RunControlService(options);

    expect(service.interruptRun("s1", "r-q1").interrupted).toBe(true);
    expect(service.interruptRun("s1", "r-q1").interrupted).toBe(false);
    expect(options.durableRuns.updateRun).toHaveBeenCalledOnce();
  });

  it("does not send terminal runs to runtime interruption", () => {
    const { options, runs } = createMockControlOptions();
    runs.set("r1", { id: "r1", sessionId: "s1", status: "completed", metadata: {}, createdAt: 1, updatedAt: 1 });

    expect(new RunControlService(options).interruptRun("s1", "r1")).toEqual({
      queuedRunIds: [],
      interrupted: false,
    });
    expect(options.runtime.interruptRun).not.toHaveBeenCalled();
  });

  it.each([
    ["input belongs to another session", { inputSessionId: "s2" }],
    ["queued run belongs to another session", { queuedSessionId: "s2" }],
    ["queued run belongs to another input", { queuedInputId: "inp-2" }],
    ["queued run is no longer pending", { queuedStatus: "completed" }],
    ["expected active run belongs to another session", { activeSessionId: "s2" }],
    ["expected active run is no longer running", { activeStatus: "completed" }],
    ["runtime owns a different active run", { runtimeActiveRunId: "r-other" }],
  ] as const)("rejects promotion before touching runtime when %s", async (_name, overrides) => {
    const { options, sessions, runs, inputs, activeRuns, queuedRuns } = createMockControlOptions();
    sessions.set("s1", { id: "s1", cwd: "/project", status: "open" });
    inputs.set("inp-1", {
      id: "inp-1",
      sessionId: overrides.inputSessionId ?? "s1",
      items: [{ type: "text", text: "steer queued" }],
      delivery: "queue",
      attachments: [],
      metadata: {},
      createdAt: 1,
    } as any);
    runs.set("r-q1", {
      id: "r-q1",
      sessionId: overrides.queuedSessionId ?? "s1",
      inputId: overrides.queuedInputId ?? "inp-1",
      status: overrides.queuedStatus ?? "pending",
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    });
    runs.set("r-act", {
      id: "r-act",
      sessionId: overrides.activeSessionId ?? "s1",
      status: overrides.activeStatus ?? "running",
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    });
    activeRuns.set("s1", overrides.runtimeActiveRunId ?? "r-act");
    queuedRuns.set("s1", ["r-q1"]);

    const service = new RunControlService(options);
    await expect(promoteQueuedRun(service, "s1", "inp-1", "r-q1", "r-act")).rejects.toThrow();

    expect(options.runtime.promoteQueuedRun).not.toHaveBeenCalled();
    expect(options.durableRuns.updateRun).not.toHaveBeenCalled();
  });

  it("awaits completed run and formats assistant output", async () => {
    const { options, runs, messages, messageParts } = createMockControlOptions();
    runs.set("r1", {
      id: "r1",
      sessionId: "s1",
      status: "completed",
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    });
    messages.set("s1", [
      { id: "m1", sessionId: "s1", runId: "r1", role: "assistant", createdAt: 1 } as any,
    ]);
    messageParts.set("s1", [
      { id: "p1", sessionId: "s1", messageId: "m1", seq: 1, type: "text", text: "Hello world", status: "completed", metadata: {}, createdAt: 1, updatedAt: 1 },
      { id: "p2", sessionId: "s1", messageId: "m1", seq: 2, type: "reasoning", text: "private reasoning", status: "completed", metadata: {}, createdAt: 1, updatedAt: 1 },
    ]);

    const service = new RunControlService(options);
    const result = await service.awaitRun("s1", "r1");

    expect(result.status).toBe("completed");
    expect(result.output).toBe("Hello world");
  });

  it("aborts await without cancelling the run", async () => {
    const { options, runs } = createMockControlOptions();
    runs.set("r1", { id: "r1", sessionId: "s1", status: "running", metadata: {}, createdAt: 1, updatedAt: 1 });
    options.runtime.waitForRun = vi.fn(() => new Promise<void>(() => {}));
    const controller = new AbortController();
    controller.abort("caller stopped waiting");

    await expect(new RunControlService(options).awaitRun("s1", "r1", {
      signal: controller.signal,
    })).rejects.toThrow("caller stopped waiting");
    expect(options.runtime.interruptRun).not.toHaveBeenCalled();
  });

  it("times out await without cancelling the run", async () => {
    const { options, runs } = createMockControlOptions();
    runs.set("r1", { id: "r1", sessionId: "s1", status: "running", metadata: {}, createdAt: 1, updatedAt: 1 });
    options.runtime.waitForRun = vi.fn(() => new Promise<void>(() => {}));

    await expect(new RunControlService(options).awaitRun("s1", "r1", {
      timeoutMs: 1,
    })).rejects.toThrow("Timed out waiting for session run: r1");
    expect(options.runtime.interruptRun).not.toHaveBeenCalled();
  });

  it("rejects promotion after stop without touching runtime", async () => {
    const { options } = createMockControlOptions();
    const service = new RunControlService(options);
    await service.stopAndDrain();

    await expect(promoteQueuedRun(service, "s1", "i1", "q1", "a1")).rejects.toThrow("stopping");
    expect(options.runtime.promoteQueuedRun).not.toHaveBeenCalled();
  });

  it("stops and drains active sessions and queued runs", async () => {
    const { options, activeRuns, queuedRuns } = createMockControlOptions();
    activeRuns.set("s1", "r-act1");
    queuedRuns.set("s1", ["r-q1"]);

    const service = new RunControlService(options);
    await service.stopAndDrain("Shutdown test");

    expect(options.runtime.interruptSession).toHaveBeenCalledWith("s1", "Shutdown test");
    expect(options.runtime.waitForRuns).toHaveBeenCalledWith(["r-act1", "r-q1"]);
  });
});
