import {hostedAgentFactory,hostedAgentFixture} from "../../../../../test-helpers/hosted-agent.js";
import { describe, expect, it, vi } from "vitest";

import { SessionPostRunMaintenance } from "../session-post-run-maintenance.js";

function createStore(runStatus = "completed") {
  const store = {
    getSession: vi.fn(() => ({
      id: "s1",
      cwd: "/repo",
      model: "gpt-test",
      updatedAt: 20,
    })),
    getRun: vi.fn(() => ({ id: "run-1", sessionId: "s1", status: runStatus })),
    listMessages: vi.fn(() => [{ id: "m1", seq: 1, role: "user", createdAt: 1 }]),
    listMessageParts: vi.fn(() => [
      { id: "p1", seq: 1, type: "text", text: "ssh ops@10.0.0.9", metadata: {} },
      { id: "p2", seq: 2, type: "reasoning", text: "private reasoning", metadata: {} },
      {
        id: "p3",
        seq: 3,
        type: "text",
        text: "partial model output",
        metadata: { modelGeneration: { generationId: "g1", attempt: 1, committed: false } },
      },
    ]),
    listSessions: vi.fn(() => []),
  };
  return {
    ...store,
    sessions: { get: store.getSession, list: store.listSessions },
    runs: { getRun: store.getRun },
    conversations: {
      listMessages: store.listMessages,
      listMessageParts: store.listMessageParts,
    },
  };
}

describe("SessionPostRunMaintenance", () => {
  it("passes the explicit completed Run to memory and skips unbound Dream work for Goals", async () => {
    const store = createStore();
    store.getRun.mockReturnValue({ id: "run-1", sessionId: "s1", status: "completed", metadata: { goalId: "g1" } } as any);
    const remember = vi.fn();
    const autoDream = vi.fn();
    const limits = { check: vi.fn() };
    const maintenance = new SessionPostRunMaintenance({ data: store as any,
      getSettings: async () => ({ memory: { enabled: true, autoExtractEnabled: true, autoDreamEnabled: true, sessionMemoryEnabled: false } } as any),
      personalizationUpdater: () => 0, autoDream, log: vi.fn(),
    });
    await maintenance.run("s1", "run-1", {memory:{remember}} as any, limits);
    expect(remember).toHaveBeenCalledWith({ automatic: true, execution: { scope: { sessionId: "s1", runId: "run-1" }, limits } });
    expect(autoDream).not.toHaveBeenCalled();
    limits.check.mockImplementation(() => { throw new Error("budget closed"); });
    remember.mockClear();
    await maintenance.run("s1", "run-1", {memory:{remember}} as any, limits);
    expect(remember).not.toHaveBeenCalled();
  });
  it("never writes automatic memory or personalization for temporary sessions", async () => {
    const store = createStore();
    store.getSession.mockReturnValue({ ...store.getSession(), storage: "memory" } as any);
    const personalizationUpdater = vi.fn(() => 1);
    const sessionMemoryWriter = vi.fn();
    const remember = vi.fn();
    const autoDream = vi.fn();
    const maintenance = new SessionPostRunMaintenance({
      data: store as any,
      getSettings: async () => ({ memory: { enabled: true, autoExtractEnabled: true, autoDreamEnabled: true } } as any),
      personalizationUpdater,
      sessionMemoryWriter,
      autoDream,
      log: vi.fn(),
    });

    await maintenance.run("s1", "run-1", {memory:{remember}} as any);

    expect(personalizationUpdater).not.toHaveBeenCalled();
    expect(sessionMemoryWriter).not.toHaveBeenCalled();
    expect(remember).not.toHaveBeenCalled();
    expect(autoDream).not.toHaveBeenCalled();
  });

  it("excludes temporary sessions from a durable session's automatic dream", async () => {
    const store = createStore();
    store.listSessions.mockReturnValue([
      { id: "durable", cwd: "/repo", updatedAt: 30 },
      { id: "temporary", cwd: "/repo", storage: "memory", updatedAt: 30 },
      { id: "other-project", cwd: "/elsewhere", updatedAt: 30 },
    ] as any);
    const autoDream = vi.fn();
    const maintenance = new SessionPostRunMaintenance({
      data: store as any,
      getSettings: async () => ({ memory: { enabled: true, autoExtractEnabled: false, autoDreamEnabled: true } } as any),
      personalizationUpdater: () => 0,
      autoDream,
      log: vi.fn(),
    });

    await maintenance.run("s1", "run-1", {memory:{remember:vi.fn()}} as any);

    expect(autoDream).toHaveBeenCalledWith(expect.objectContaining({ recentSessionIds: ["durable"] }));
  });
  it("passes a bound session goal into the checkpoint", async () => {
    const store = createStore();
    store.getRun.mockReturnValue({ id: "run-1", sessionId: "s1", status: "completed", metadata: { goalId: "goal-1" } } as any);
    const sessionMemoryWriter = vi.fn();
    const maintenance = new SessionPostRunMaintenance({
      data: {
        ...store,
        goals: { getGoal: () => ({ id: "goal-1", objective: "Fix the auth bug" }) },
      } as any,
      getSettings: async () => ({ memory: { enabled: true, sessionMemoryEnabled: true, autoExtractEnabled: false } } as any),
      personalizationUpdater: () => 0,
      sessionMemoryWriter,
      log: vi.fn(),
    });

    await maintenance.run("s1", "run-1", {memory:{remember:vi.fn()}} as any);

    expect(sessionMemoryWriter).toHaveBeenCalledWith("/repo", [
      { id: "m1", createdAt: 1, role: "user", content: "ssh ops@10.0.0.9" },
    ], "s1", "Fix the auth bug");
  });

  it("runs personalization and semantic memory after a completed run", async () => {
    const store = createStore();
    const remember = vi.fn(async () => ({ skipped: true, writtenIds: [], titles: [] }));
    const personalizationUpdater = vi.fn(() => 1);
    const sessionMemoryWriter = vi.fn();
    const maintenance = new SessionPostRunMaintenance({
      data: store as any,
      getSettings: vi.fn(async () => ({
        memory: {
          enabled: true,
          sessionMemoryEnabled: true,
          autoExtractEnabled: true,
          autoDreamEnabled: false,
        },
      } as any)),
      personalizationUpdater,
      sessionMemoryWriter,
      log: vi.fn(),
    });

    await maintenance.run("s1", "run-1", {memory:{remember}} as any);

    expect(personalizationUpdater).toHaveBeenCalledWith([
      { id: "m1", createdAt: 1, role: "user", content: "ssh ops@10.0.0.9" },
    ], "/repo", "s1");
    expect(sessionMemoryWriter).toHaveBeenCalledWith("/repo", [
      { id: "m1", createdAt: 1, role: "user", content: "ssh ops@10.0.0.9" },
    ], "s1");
    expect(remember).toHaveBeenCalledWith({ automatic: true });
  });

  it("does nothing for a non-completed run", async () => {
    const getSettings = vi.fn();
    const maintenance = new SessionPostRunMaintenance({
      data: createStore("failed") as any,
      getSettings,
      log: vi.fn(),
    });

    await maintenance.run("s1", "run-1", {memory:{remember:vi.fn()}} as any);

    expect(getSettings).not.toHaveBeenCalled();
  });

  it("keeps personalization active when semantic memory is disabled", async () => {
    const personalizationUpdater = vi.fn(() => 1);
    const remember = vi.fn();
    const sessionMemoryWriter = vi.fn();
    const maintenance = new SessionPostRunMaintenance({
      data: createStore() as any,
      getSettings: vi.fn(async () => ({ memory: { enabled: false } } as any)),
      personalizationUpdater,
      sessionMemoryWriter,
      log: vi.fn(),
    });

    await maintenance.run("s1", "run-1", {memory:{remember}} as any);

    expect(personalizationUpdater).toHaveBeenCalledOnce();
    expect(remember).not.toHaveBeenCalled();
    expect(sessionMemoryWriter).toHaveBeenCalledOnce();
  });

  it("logs best-effort failures without failing the completed run", async () => {
    const log = vi.fn();
    const maintenance = new SessionPostRunMaintenance({
      data: createStore() as any,
      getSettings: vi.fn(async () => ({
        memory: { enabled: true, sessionMemoryEnabled: false, autoExtractEnabled: false },
      } as any)),
      personalizationUpdater: vi.fn(() => { throw new Error("disk full"); }),
      log,
    });

    await expect(maintenance.run("s1", "run-1", {memory:{remember:vi.fn()}} as any)).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      event: "session.personalization.extract_failed",
      error: "disk full",
    }));
  });

  it("does not reopen a completed run when loading maintenance settings fails", async () => {
    const log = vi.fn();
    const maintenance = new SessionPostRunMaintenance({
      data: createStore() as any,
      getSettings: vi.fn(async () => { throw new Error("bad settings"); }),
      log,
    });

    await expect(
      maintenance.run("s1", "run-1", {memory:{remember:vi.fn()}} as any),
    ).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      event: "session.post_run_maintenance_failed",
      error: "bad settings",
    }));
  });
});
