import { describe, expect, it } from "vitest";

import { DaemonOperationGate, DaemonOperationUnavailableError } from "../daemon-operation-gate.js";

describe("DaemonOperationGate", () => {
  it("reserves closing while existing readers drain without admitting new users or blocking other sessions", async () => {
    const gate = new DaemonOperationGate();
    const first = gate.enter({ sessionId: "s1", cwd: "/repo" });
    const second = gate.enter({ sessionId: "s1", cwd: "/repo" });
    const closing = gate.tryEnterClosingBarrier({ kind: "session", sessionId: "s1", cwd: "/repo" })!;
    expect(closing).toBeDefined();
    let drained = false;
    const waiting = closing.waitForShared().then(() => { drained = true; });
    expect(() => gate.enter({ sessionId: "s1", cwd: "/repo" })).toThrow(DaemonOperationUnavailableError);
    const unrelated = gate.enter({ sessionId: "s2", cwd: "/repo" });
    expect(gate.tryEnterBarrier({ kind: "session", sessionId: "s1", cwd: "/repo" }, () => true)).toBeUndefined();
    first.release();
    await Promise.resolve();
    expect(drained).toBe(false);
    second.release();
    await waiting;
    expect(drained).toBe(true);
    unrelated.release();
    closing.release();
    expect(() => gate.enter({ sessionId: "s1", cwd: "/repo" }).release()).not.toThrow();
  });

  it("rejects closing when an existing mutation owns the same session or workspace", () => {
    const gate = new DaemonOperationGate();
    const mutation = gate.tryEnterBarrier({ kind: "cwd", cwd: "/repo" }, () => true)!;
    expect(gate.tryEnterClosingBarrier({ kind: "session", sessionId: "s1", cwd: "/repo" })).toBeUndefined();
    const unrelated = gate.tryEnterClosingBarrier({ kind: "session", sessionId: "s2", cwd: "/elsewhere" })!;
    expect(unrelated).toBeDefined();
    unrelated.release();
    mutation.release();
  });

  it("reserves a workspace barrier only after every remaining user can be drained", async () => {
    const gate = new DaemonOperationGate();
    const scope = { kind: "cwd", cwd: "/repo" } as const;
    const app = gate.enter({ sessionId: "app", cwd: "/repo", appRunId: "target" });
    const blocker = gate.enter({ sessionId: "other", cwd: "/repo", appRunId: "other-action" });
    const canDrain = (user: { appRunId?: string }) => user.appRunId === "target";

    expect(gate.tryEnterDrainingBarrier(scope, canDrain, () => true)).toBeUndefined();
    blocker.release();
    const reserved = gate.tryEnterDrainingBarrier(scope, canDrain, () => true)!;
    expect(reserved).toBeDefined();
    expect(() => gate.enter({ sessionId: "new", cwd: "/repo" })).toThrow(DaemonOperationUnavailableError);
    const outside = gate.enter({ sessionId: "outside", cwd: "/outside" });

    let drained = false;
    const waiting = reserved.waitForShared().then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    app.release();
    await waiting;
    expect(drained).toBe(true);
    expect(() => gate.enter({ sessionId: "new", cwd: "/repo" })).toThrow(DaemonOperationUnavailableError);
    reserved.release();
    gate.enter({ sessionId: "new", cwd: "/repo" }).release();
    outside.release();
  });

  it("linearizes shared runtime access with scoped and global barriers", () => {
    const gate = new DaemonOperationGate();
    const shared = gate.enter({ sessionId: "s1", cwd: "/repo" });

    expect(gate.tryEnterBarrier({ kind: "session", sessionId: "s1", cwd: "/repo" }, () => true)).toBeUndefined();
    const other = gate.tryEnterBarrier({ kind: "cwd", cwd: "/other" }, () => true)!;
    expect(other).toBeDefined();
    other.release();
    shared.release();

    const barrier = gate.tryEnterBarrier({ kind: "cwd", cwd: "/repo" }, () => true)!;
    expect(() => gate.enter({ sessionId: "s2", cwd: "/repo" })).toThrow(DaemonOperationUnavailableError);
    expect(() => gate.enter({ sessionId: "s3", cwd: "/other" })).not.toThrow();
    barrier.release();
  });

  it("closes admission immediately and waits for existing leases to drain", async () => {
    const gate = new DaemonOperationGate();
    const lease = gate.enter({ sessionId: "s1", cwd: "/repo" });
    let drained = false;
    const shutdown = gate.beginShutdown().then(() => {
      drained = true;
    });

    expect(gate.accepting).toBe(false);
    expect(() => gate.enter({ sessionId: "s2", cwd: "/repo" })).toThrowError(/closing/);
    await Promise.resolve();
    expect(drained).toBe(false);

    lease.release();
    await shutdown;
    expect(drained).toBe(true);
    gate.markClosed();
  });

  it("protects a worktree and its descendants without blocking an independent repository", () => {
    const gate = new DaemonOperationGate();
    const unrelated = gate.enter({ sessionId: "other", cwd: "/worktree-other" });
    const nested = gate.enter({ sessionId: "nested", cwd: "/worktree/child" });
    const cleanup = { kind: "cwd-tree", cwd: "/worktree" } as const;
    expect(gate.tryEnterBarrier(cleanup, () => true)).toBeUndefined();
    nested.release();
    const lease = gate.tryEnterBarrier(cleanup, () => true)!;
    expect(lease).toBeDefined();
    expect(() => gate.enter({ sessionId: "new", cwd: "/worktree/child" })).toThrow(DaemonOperationUnavailableError);
    expect(gate.tryEnterBarrier({ kind: "cwd-tree", cwd: "/worktree/child" }, () => true)).toBeUndefined();
    expect(() => gate.enter({ sessionId: "new-other", cwd: "/worktree-other" }).release()).not.toThrow();
    unrelated.release();
    lease.release();
  });

  it("reports which maintenance operation blocks a session and clears it after release", () => {
    const gate = new DaemonOperationGate();
    const barrier = gate.tryEnterBarrier({ kind: "session", sessionId: "s1", cwd: "/repo" }, () => true, { operationId: "compact-1", operationName: "压缩上下文", startedAt: 123 })!;
    try {
      gate.enter({ sessionId: "s1", cwd: "/repo" });
      throw new Error("expected maintenance conflict");
    } catch (error) {
      expect(error).toMatchObject({
        reason: "blocked",
        blocker: {
          operationId: "compact-1",
          operationName: "压缩上下文",
          startedAt: 123,
        },
      });
      expect((error as Error).message).toContain("压缩上下文");
    }
    barrier.release();
    expect(() => gate.enter({ sessionId: "s1", cwd: "/repo" }).release()).not.toThrow();
  });
});
