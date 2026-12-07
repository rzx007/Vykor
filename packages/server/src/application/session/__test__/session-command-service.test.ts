import { describe, expect, it, vi } from "vitest";
import type { ContextUsageSnapshot } from "@vykor/core/context-budget";

import { SessionApplicationError } from "../session-application-error.js";
import { ContextUsageCache } from "../../context-usage/context-usage-cache.js";
import {
  SessionCommandService,
  type SessionCommandServiceOptions,
} from "../session-command-service.js";

const session = {
  id: "s1",
  cwd: "/repo",
  title: "Session",
  model: "gpt-test",
  status: "idle" as const,
  metadata: { runtime: { model: "gpt-test" } },
  createdAt: 1,
  updatedAt: 1,
};

const usageSnapshot: ContextUsageSnapshot = {
  model: "gpt-test", contextWindow: 100_000, estimatedInputTokens: 100,
  percentFull: 0.001, estimator: "heuristic_v1", buckets: [], tips: [],
  computedAt: "2026-10-13T00:00:00.000Z", source: "session_cache",
};

function createService(overrides: {
  sessionRecord?: typeof session | null;
  hasWork?: boolean;
  barrierBlocked?: boolean;
  validateRequestSelection?: SessionCommandServiceOptions["validateRequestSelection"];
  persistSession?: boolean;
} = {}) {
  let currentSession = overrides.sessionRecord === null ? undefined : (overrides.sessionRecord ?? session);
  const sessions = {
    createSession: vi.fn((input) => ({ ...session, ...input })),
    getSession: vi.fn(() => currentSession),
    updateSession: vi.fn((_id, input) => {
      const updated = { ...(currentSession ?? session), ...input };
      if (overrides.persistSession) currentSession = updated;
      return updated;
    }),
    archiveSession: vi.fn(() => ({ ...session, status: "archived" as const })),
    beginArchive: vi.fn(() => ({ ...session, status: "closing" as const })),
    listChildSessions: vi.fn(() => []),
    deleteSessionTree: vi.fn((id: string) => [id]),
    forkSessionWithHistory: vi.fn((input: any) => ({ ...session, ...input.session })),
  };
  const transactions = {
    transaction: vi.fn((work: () => unknown) => work()),
    createMessage: vi.fn((input) => ({ id: "msg-switch", ...input })),
    upsertMessagePart: vi.fn((input) => ({ id: "part-switch", ...input })),
  };
  const runtimeControl = {
    closeAgent: vi.fn(async () => {}),
    hasActiveWorkForSession: vi.fn(() => false),
    interruptSession: vi.fn(() => ({ activeRunId: "r1", queuedRunIds: [] })),
    waitForRuns: vi.fn(async () => {}),
    hasRunWork: vi.fn(() => overrides.hasWork ?? false),
    interruptLiveChild: vi.fn(async () => false),
    hasLiveChild: vi.fn(() => false),
    warmSession: vi.fn(),
  };
  let barrierReleased = false;
  const operationGate = {
    tryEnterClosingBarrier: vi.fn(() => overrides.barrierBlocked ? null : {
      release: () => { barrierReleased = true; }, waitForShared: async () => {},
    }),
    tryEnterBarrier: vi.fn((_target, predicate) => {
      if (overrides.barrierBlocked) return null;
      if (predicate && !predicate()) return null;
      return { release: () => { barrierReleased = true; } };
    }),
    hasActiveBarriers: vi.fn(() => false),
  };
  const events = {
    checkpoint: vi.fn(() => 42),
    publishSince: vi.fn(),
  };
  const contextUsageCache = new ContextUsageCache();
  vi.spyOn(contextUsageCache, "invalidate");

  const options: SessionCommandServiceOptions = {
    sessions,
    transactions,
    runtimeControl,
    operationGate,
    events,
    contextUsageCache,
    validateRequestSelection: overrides.validateRequestSelection,
  };

  const service = new SessionCommandService(options);
  return {
    service,
    sessions,
    transactions,
    runtimeControl,
    operationGate,
    events,
    contextUsageCache,
    isBarrierReleased: () => barrierReleased,
  };
}

describe("SessionCommandService", () => {
  describe("createSession", () => {
    it("creates a session with runtime metadata, warms it, and publishes events", () => {
      const { service, sessions, runtimeControl, events } = createService();

      const created = service.createSession({
        id: "s2",
        cwd: "/repo",
        metadata: { runtime: { model: "custom-model" } },
      });

      expect(sessions.createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "s2",
          cwd: "/repo",
          model: "custom-model",
          metadata: expect.objectContaining({
            runtime: expect.objectContaining({ model: "custom-model" }),
          }),
        }),
      );
      expect(runtimeControl.warmSession).toHaveBeenCalledWith(created);
      expect(events.publishSince).toHaveBeenCalledWith(42);
    });
  });

  describe("updateSession", () => {
    it("hot-switches all approval modes without replacing the active Run revision", async () => {
      const { service, sessions } = createService({
        hasWork: true, persistSession: true,
        sessionRecord: { ...session, metadata: {
          runtimeRevision: 7,
          runtime: { model: "gpt-test", approvalMode: "ask", workMode: "execute" },
        } } as any,
      });
      for (const approvalMode of ["auto_review", "full_access", "ask"] as const) {
        const updated = await service.updateSession("s1", { metadata: { runtime: { approvalMode } } });
        expect(updated.metadata).toMatchObject({ runtimeRevision: 7, runtime: { approvalMode, workMode: "execute" } });
        expect(sessions.getSession("s1")?.metadata).toMatchObject({ runtime: { approvalMode } });
      }
    });

    it("rejects an invalid approval mode before changing the session", async () => {
      const { service, sessions } = createService({ persistSession: true });
      await expect(service.updateSession("s1", { metadata: { runtime: { approvalMode: "anything" } } }))
        .rejects.toMatchObject({ code: "invalid_request" });
      expect(sessions.getSession("s1")?.metadata).toEqual({ runtime: { model: "gpt-test" } });
    });

    it("selects the first explicit approval mode during an active Run", async () => {
      const { service } = createService({ hasWork: true });
      await expect(service.updateSession("s1", { metadata: { runtime: { approvalMode: "full_access" } } }))
        .resolves.toMatchObject({ metadata: { runtimeRevision: 0, runtime: { model: "gpt-test", approvalMode: "full_access" } } });
    });

    it("does not restore execution during an active read-only Run", async () => {
      const { service } = createService({ hasWork: true, sessionRecord: {
        ...session, metadata: { runtime: { model: "gpt-test", approvalMode: "full_access", workMode: "plan" } },
      } });
      await expect(service.updateSession("s1", { metadata: { runtime: { workMode: "execute" } } }))
        .rejects.toMatchObject({ status: 409 });
    });

    it("rejects setting the retired reply style", async () => {
      const { service } = createService({ hasWork: true, persistSession: true });
      await expect(service.updateSession("s1", { metadata: { runtime: { replyStyle: "direct" } } })).rejects.toThrow(/Unknown runtime config/);
    });
    it("stops following the default effort after an explicit session choice", async () => {
      const { service } = createService({
        sessionRecord: {
          ...session,
          metadata: {
            runtime: { model: "gpt-test" },
            runtimeDefaultFields: ["effort"],
          },
        } as any,
      });
      const updated = await service.updateSession("s1", {
        metadata: { runtime: { effort: "high" } },
      });
      expect(updated.metadata.runtimeDefaultFields).toEqual([]);
      expect(updated.metadata.runtime).toMatchObject({ effort: "high" });
    });

    it.each([0, 5])("accepts an explicit turn limit %s during a run and stops following the default", async (maxTurns) => {
      const { service, runtimeControl } = createService({
        hasWork: true,
        sessionRecord: {
          ...session,
          metadata: {
            runtime: { model: "gpt-test", maxTurns: 3 },
            runtimeDefaultFields: ["maxTurns"],
          },
        } as any,
      });
      const updated = await service.updateSession("s1", {
        metadata: { runtime: { maxTurns } },
      });
      expect(updated.metadata.runtimeDefaultFields).toEqual([]);
      expect(updated.metadata.runtime).toMatchObject({ maxTurns });
      expect(runtimeControl.closeAgent).not.toHaveBeenCalled();
    });

    it("accepts a session prompt during a run and stops following the file prompt", async () => {
      const { service, runtimeControl } = createService({
        hasWork: true,
        sessionRecord: {
          ...session,
          metadata: {
            runtime: { model: "gpt-test" },
            runtimeDefaultFields: ["systemPrompt"],
          },
        } as any,
      });
      const updated = await service.updateSession("s1", {
        metadata: { runtime: { systemPrompt: "session instructions" } },
      });
      expect(updated.metadata.runtimeDefaultFields).toEqual([]);
      expect(runtimeControl.closeAgent).not.toHaveBeenCalled();
    });

    it("merges overlapping live updates in arrival order", async () => {
      let releaseFirst!: () => void;
      let signalFirst!: () => void;
      const held = new Promise<void>((resolve) => { releaseFirst = resolve; });
      const firstStarted = new Promise<void>((resolve) => { signalFirst = resolve; });
      const { service, sessions } = createService({
        persistSession: true,
        validateRequestSelection: async ({ next }) => {
          if (next.model === "model-b") {
            signalFirst();
            await held;
          }
          return {};
        },
      });
      const first = service.updateSession("s1", { metadata: { runtime: { model: "model-b" } } });
      await firstStarted;
      const second = service.updateSession("s1", { metadata: { runtime: { effort: "high" } } });
      releaseFirst();
      await Promise.all([first, second]);
      expect(sessions.getSession("s1")?.metadata).toMatchObject({
        runtime: { model: "model-b", effort: "high" }, runtimeRevision: 2,
      });
    });

    it("rejects an invalid request selection before persisting it", async () => {
      const { service, sessions } = createService({
        validateRequestSelection: async () => { throw new Error("unsupported effort"); },
      });
      await expect(service.updateSession("s1", {
        metadata: { runtime: { effort: "invalid" } },
      })).rejects.toThrow("unsupported effort");
      expect(sessions.updateSession).not.toHaveBeenCalled();
    });

    it("normalizes an inherited effort in the durable selection", async () => {
      const { service } = createService({
        validateRequestSelection: async () => ({ effort: "" }),
      });
      await expect(service.updateSession("s1", {
        metadata: { runtime: { model: "other-model" } },
      })).resolves.toMatchObject({
        metadata: { runtime: { model: "other-model", effort: "" } },
      });
    });

    it("fails when session does not exist", async () => {
      const { service } = createService({ sessionRecord: null });

      await expect(service.updateSession("missing", { title: "New" })).rejects.toMatchObject({
        status: 404,
        message: "Session not found",
      });
    });

    it("persists request configuration while session work is active without closing its agent", async () => {
      const { service, runtimeControl, operationGate } = createService({ hasWork: true });

      await expect(
        service.updateSession("s1", {
          metadata: { runtime: { model: "another-model", effort: "high" } },
        }),
      ).resolves.toMatchObject({
        metadata: {
          runtime: { model: "another-model", effort: "high" },
          runtimeRevision: 1,
        },
      });

      expect(operationGate.tryEnterBarrier).not.toHaveBeenCalled();
      expect(runtimeControl.closeAgent).not.toHaveBeenCalled();
    });

    it("still blocks a mixed agent change while the session is active", async () => {
      const { service, sessions } = createService({ hasWork: true });
      await expect(service.updateSession("s1", {
        agent: "reviewer",
        metadata: { runtime: { model: "another-model" } },
      })).rejects.toMatchObject({ status: 409 });
      expect(sessions.updateSession).not.toHaveBeenCalled();
    });

    it("clears an inherited provider URL when changing provider", async () => {
      const { service } = createService({
        sessionRecord: {
          ...session,
          metadata: { runtime: { model: "gpt-test", provider: "openai", baseUrl: "https://old.example/v1" } },
        },
      });
      await expect(service.updateSession("s1", {
        metadata: { runtime: { model: "deepseek-chat", provider: "deepseek" } },
      })).resolves.toMatchObject({
        metadata: { runtime: { model: "deepseek-chat", provider: "deepseek", baseUrl: "" } },
      });
    });

    it("records a model divider immediately when an idle session changes models", async () => {
      const { service, sessions, transactions, runtimeControl, contextUsageCache, events } = createService();

      await service.updateSession("s1", { metadata: { runtime: { model: "gpt-4o" } } });

      expect(transactions.createMessage).toHaveBeenCalledWith({
        sessionId: "s1",
        role: "system",
        metadata: { presentation: {
          kind: "model_switch", fromModel: "gpt-test", toModel: "gpt-4o",
        } },
      });
      expect(transactions.upsertMessagePart).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: "s1", messageId: "msg-switch", type: "text",
        status: "completed", text: "模型已切换 gpt-test → gpt-4o",
      }));
      expect(runtimeControl.closeAgent).not.toHaveBeenCalled();
      expect(contextUsageCache.invalidate).toHaveBeenCalledWith("s1");
      expect(events.publishSince).toHaveBeenCalledWith(42);
    });

    it("does not record a divider when the model changes during a run", async () => {
      const { service, transactions } = createService({ hasWork: true });

      await service.updateSession("s1", { metadata: { runtime: { model: "gpt-4o" } } });

      expect(transactions.createMessage).not.toHaveBeenCalled();
      expect(transactions.upsertMessagePart).not.toHaveBeenCalled();
    });

    it("updates title only without barrier or model switch message", async () => {
      const { service, sessions, transactions, operationGate, events } = createService();

      await service.updateSession("s1", { title: "Renamed Title" });

      expect(operationGate.tryEnterBarrier).not.toHaveBeenCalled();
      expect(transactions.createMessage).not.toHaveBeenCalled();
      expect(sessions.updateSession).toHaveBeenCalledWith("s1", expect.objectContaining({
        title: "Renamed Title",
      }));
      expect(events.publishSince).toHaveBeenCalledWith(42);
    });

    it("does not accept a client-supplied runtime revision", async () => {
      const { service } = createService();
      const updated = await service.updateSession("s1", {
        title: "renamed",
        metadata: { runtimeRevision: "corrupted" },
      });
      expect(updated.metadata.runtimeRevision).toBeUndefined();
    });
  });

  describe("forkSession", () => {
    it("passes the requested temporary storage to the history fork", () => {
      const { service, sessions } = createService();

      service.forkSession("s1", { storage: "memory" });

      expect(sessions.forkSessionWithHistory).toHaveBeenCalledWith(expect.objectContaining({
        sourceSessionId: "s1",
        session: expect.objectContaining({ parentId: "s1", storage: "memory" }),
      }));
    });
    it("fails when source session does not exist", () => {
      const { service } = createService({ sessionRecord: null });

      expect(() => service.forkSession("missing")).toThrowError(
        new SessionApplicationError(404, "Session not found: missing"),
      );
    });

    it("maps Fork point not found error to 404", () => {
      const { service, sessions } = createService();
      sessions.forkSessionWithHistory.mockImplementation(() => {
        throw new Error("Fork point not found");
      });

      expect(() => service.forkSession("s1", { beforeMessageId: "invalid" })).toThrowError(
        new SessionApplicationError(404, "Fork point not found"),
      );
    });

    it("forks session, warms it, and publishes events", () => {
      const { service, sessions, runtimeControl, events } = createService();

      service.forkSession("s1", { afterMessageId: "m-1" });

      expect(sessions.forkSessionWithHistory).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceSessionId: "s1",
          afterMessageId: "m-1",
          session: expect.objectContaining({
            parentId: "s1",
            cwd: "/repo",
            title: "Session fork",
            model: "gpt-test",
          }),
        }),
      );
      expect(runtimeControl.warmSession).toHaveBeenCalled();
      expect(events.publishSince).toHaveBeenCalledWith(42);
    });
  });

  describe("archiveSessionTree", () => {
    it("releases cached context usage after archiving a session", async () => {
      const { service, contextUsageCache } = createService();
      const cached = usageSnapshot;
      contextUsageCache.set("s1", cached);
      contextUsageCache.set("other", cached);

      await service.archiveSessionTree("s1");

      expect(contextUsageCache.get("s1")).toBeUndefined();
      expect(contextUsageCache.get("other")).toBe(cached);
    });

    it("returns immediately if session is already archived", async () => {
      const { service, sessions } = createService({
        sessionRecord: { ...session, status: "archived" },
      });

      const result = await service.archiveSessionTree("s1");

      expect(result.status).toBe("archived");
      expect(sessions.archiveSession).not.toHaveBeenCalled();
    });

    it("fails archive when session does not exist", async () => {
      const { service } = createService({ sessionRecord: null });

      await expect(service.archiveSessionTree("missing")).rejects.toMatchObject({
        status: 404,
      });
    });

    it("fails archive when session is busy with another operation", async () => {
      const { service } = createService({ barrierBlocked: true });

      await expect(service.archiveSessionTree("s1")).rejects.toMatchObject({
        status: 409,
        message: "Session is busy with another operation",
      });
    });

    it("deduplicates concurrent archiveSessionTree calls", async () => {
      const { service, sessions, runtimeControl } = createService();
      let resolveClose!: () => void;
      const closePromise = new Promise<void>((resolve) => {
        resolveClose = resolve;
      });
      runtimeControl.closeAgent.mockReturnValue(closePromise);

      const p1 = service.archiveSessionTree("s1");
      const p2 = service.archiveSessionTree("s1");

      resolveClose();
      const [r1, r2] = await Promise.all([p1, p2]);

      expect(r1).toBe(r2);
      expect(sessions.archiveSession).toHaveBeenCalledTimes(1);
    });
  });

  describe("deleteSessionTree", () => {
    it("releases cached context usage for every deleted descendant", async () => {
      const { service, sessions, contextUsageCache } = createService();
      const child = { ...session, id: "child-1", parentId: "s1" };
      sessions.listChildSessions.mockImplementation((id: string) => id === "s1" ? [child as any] : []);
      sessions.deleteSessionTree.mockReturnValue(["s1", "child-1"]);
      const cached = usageSnapshot;
      for (const id of ["s1", "child-1", "other"]) contextUsageCache.set(id, cached);

      await service.deleteSessionTree("s1");

      expect(contextUsageCache.get("s1")).toBeUndefined();
      expect(contextUsageCache.get("child-1")).toBeUndefined();
      expect(contextUsageCache.get("other")).toBe(cached);
    });

    it("keeps context usage when durable deletion fails", async () => {
      const { service, sessions, contextUsageCache } = createService();
      const cached = usageSnapshot;
      contextUsageCache.set("s1", cached);
      sessions.deleteSessionTree.mockImplementation(() => { throw new Error("delete failed"); });

      await expect(service.deleteSessionTree("s1")).rejects.toThrow("delete failed");

      expect(contextUsageCache.get("s1")).toBe(cached);
    });

    it("fails delete when session does not exist", async () => {
      const { service } = createService({ sessionRecord: null });

      await expect(service.deleteSessionTree("missing")).rejects.toMatchObject({
        status: 404,
      });
    });

    it("fails delete when session is busy with another operation", async () => {
      const { service } = createService({ barrierBlocked: true });

      await expect(service.deleteSessionTree("s1")).rejects.toMatchObject({
        status: 409,
        message: "Session is busy with another operation",
      });
    });

    it("deletes child sessions recursively, cleans up runtime, and releases operation lease", async () => {
      const { service, sessions, runtimeControl, events, isBarrierReleased } = createService();
      const child = { ...session, id: "child-1", parentId: "s1" };
      sessions.listChildSessions.mockImplementation((id: string) => (id === "s1" ? [child as any] : []));
      sessions.deleteSessionTree.mockImplementation(() => {
        expect(isBarrierReleased()).toBe(false);
        return ["s1", "child-1"];
      });

      const deletedIds = await service.deleteSessionTree("s1");

      expect(deletedIds).toEqual(["s1", "child-1"]);
      expect(runtimeControl.interruptLiveChild).toHaveBeenCalledWith("s1", "Session deleted");
      expect(runtimeControl.interruptSession).toHaveBeenCalledWith("s1");
      expect(runtimeControl.closeAgent).toHaveBeenCalledWith("s1");
      expect(sessions.deleteSessionTree).toHaveBeenCalledWith("s1");
      expect(sessions.deleteSessionTree).toHaveBeenCalledTimes(1);
      expect(events.publishSince).toHaveBeenCalledWith(42);
      expect(sessions.beginArchive).toHaveBeenCalledWith("s1");
      expect(sessions.beginArchive).toHaveBeenCalledWith("child-1");
      expect(isBarrierReleased()).toBe(true);
    });

    it("releases the deletion barrier and leaves accepted closing state for reconciliation when persistence fails", async () => {
      const { service, sessions, isBarrierReleased } = createService();
      sessions.deleteSessionTree.mockImplementation(() => {
        throw new Error("delete failed");
      });

      await expect(service.deleteSessionTree("s1")).rejects.toThrow("delete failed");

      expect(sessions.beginArchive).toHaveBeenCalledWith("s1");
      expect(isBarrierReleased()).toBe(true);
    });
  });
});
