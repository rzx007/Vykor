import { randomUUID } from "node:crypto";
import { isAbsolute, relative, sep } from "node:path";

export interface DaemonOperationScope {
  sessionId: string;
  cwd: string;
  /** Set by the App executor for the lifetime of its admitted action. */
  appRunId?: string;
}

export type DaemonOperationBarrier =
  | { kind: "global" }
  | { kind: "plugin"; pluginId: string }
  | { kind: "cwd"; cwd: string }
  | { kind: "cwd-tree"; cwd: string }
  | { kind: "session"; sessionId: string; cwd: string };

export interface DaemonOperationLease {
  release(): void;
}

export interface DaemonClosingLease extends DaemonOperationLease {
  waitForShared(): Promise<void>;
}

export interface DaemonMaintenanceInfo {
  operationId: string;
  operationName: string;
  startedAt: number;
}

export class DaemonOperationUnavailableError extends Error {
  constructor(
    readonly reason: "closing" | "blocked",
    readonly blocker?: DaemonMaintenanceInfo,
  ) {
    super(
      reason === "closing"
        ? "Daemon is closing"
        : blocker
          ? `Daemon operation is blocked by maintenance: ${blocker.operationName}`
          : "Daemon operation is blocked by maintenance",
    );
    this.name = "DaemonOperationUnavailableError";
  }
}

type BarrierRecord = DaemonOperationBarrier & {
  token: symbol;
  maintenance: DaemonMaintenanceInfo;
};
type SharedRecord = DaemonOperationScope & { token: symbol };

/** Linearizes normal runtime access with session/cwd/global maintenance and shutdown. */
export class DaemonOperationGate {
  private phase: "open" | "closing" | "closed" = "open";
  private readonly shared = new Map<symbol, SharedRecord>();
  private readonly barriers = new Map<symbol, BarrierRecord>();
  private readonly drainWaiters = new Set<() => void>();
  private readonly barrierWaiters = new Set<() => void>();

  get accepting(): boolean {
    return this.phase === "open";
  }

  enter(scope: DaemonOperationScope): DaemonOperationLease {
    if (this.phase !== "open") throw new DaemonOperationUnavailableError("closing");
    const blocker = [...this.barriers.values()].find((barrier) =>
      conflictsWithScope(barrier, scope),
    );
    if (blocker) throw new DaemonOperationUnavailableError("blocked", blocker.maintenance);
    const token = Symbol("daemon-operation");
    this.shared.set(token, { token, ...scope });
    return this.lease(() => this.shared.delete(token));
  }

  tryEnterBarrier(
    barrier: DaemonOperationBarrier,
    isIdle: () => boolean,
    maintenance: DaemonMaintenanceInfo = {
      operationId: randomUUID(),
      operationName: "系统维护",
      startedAt: Date.now(),
    },
  ): DaemonOperationLease | undefined {
    if (this.phase !== "open") return undefined;
    if (this.hasBarrierConflict(barrier)) return undefined;
    if (!isIdle()) return undefined;
    const token = Symbol(`daemon-${barrier.kind}-barrier`);
    this.barriers.set(token, { token, ...barrier, maintenance });
    return this.lease(() => this.barriers.delete(token));
  }

  /** Reserve a session close before asking its existing runtime users to stop. */
  tryEnterClosingBarrier(
    barrier: Extract<DaemonOperationBarrier, { kind: "session" }>,
    maintenance: DaemonMaintenanceInfo = {
      operationId: randomUUID(), operationName: "关闭会话", startedAt: Date.now(),
    },
  ): DaemonClosingLease | undefined {
    return this.tryEnterDrainingBarrier(barrier, () => true, () => true, maintenance);
  }

  /** Reserve before cancelling existing users. Only explicitly drainable work may overlap. */
  tryEnterDrainingBarrier(
    barrier: DaemonOperationBarrier,
    canDrain: (scope: DaemonOperationScope) => boolean,
    isIdle: () => boolean,
    maintenance: DaemonMaintenanceInfo = {
      operationId: randomUUID(), operationName: "系统维护", startedAt: Date.now(),
    },
  ): DaemonClosingLease | undefined {
    if (this.phase !== "open" || [...this.barriers.values()].some(active => barriersConflict(barrier, active))) return;
    if ([...this.shared.values()].some(scope => conflictsWithScope(barrier, scope) && !canDrain(scope))) return;
    if (!isIdle()) return;
    const token = Symbol(`daemon-${barrier.kind}-drain`);
    this.barriers.set(token, { token, ...barrier, maintenance });
    return {
      ...this.lease(() => this.barriers.delete(token)),
      waitForShared: async () => {
        while (this.barriers.has(token) && [...this.shared.values()].some(scope => conflictsWithScope(barrier, scope)))
          await new Promise<void>(resolve => this.barrierWaiters.add(resolve));
      },
    };
  }

  async waitForBarrier(barrier: DaemonOperationBarrier): Promise<void> {
    while (this.accepting && this.hasBarrierConflict(barrier))
      await new Promise<void>(resolve => this.barrierWaiters.add(resolve));
    if (!this.accepting) throw new DaemonOperationUnavailableError("closing");
  }

  private hasBarrierConflict(barrier: DaemonOperationBarrier): boolean {
    return [...this.shared.values()].some(scope => conflictsWithScope(barrier, scope)) ||
      [...this.barriers.values()].some(active => barriersConflict(barrier, active));
  }

  async beginShutdown(): Promise<void> {
    if (this.phase === "closed") return;
    this.phase = "closing";
    this.wakeBarrierWaiters();
    if (this.shared.size === 0 && this.barriers.size === 0) return;
    await new Promise<void>((resolve) => this.drainWaiters.add(resolve));
  }

  markClosed(): void {
    this.phase = "closed";
    this.wakeBarrierWaiters();
    this.resolveDrainWaiters();
  }

  private lease(release: () => boolean): DaemonOperationLease {
    let active = true;
    return {
      release: () => {
        if (!active) return;
        active = false;
        release();
        this.wakeBarrierWaiters();
        this.resolveDrainWaiters();
      },
    };
  }

  private wakeBarrierWaiters(): void {
    for (const resolve of this.barrierWaiters) resolve();
    this.barrierWaiters.clear();
  }

  private resolveDrainWaiters(): void {
    if (this.shared.size > 0 || this.barriers.size > 0) return;
    for (const resolve of this.drainWaiters) resolve();
    this.drainWaiters.clear();
  }
}

function conflictsWithScope(barrier: DaemonOperationBarrier, scope: DaemonOperationScope): boolean {
  if (barrier.kind === "global") return true;
  if (barrier.kind === "plugin") return false;
  if (barrier.kind === "cwd-tree") return atOrBelow(barrier.cwd, scope.cwd);
  if (barrier.kind === "cwd") return barrier.cwd === scope.cwd;
  return barrier.sessionId === scope.sessionId;
}

function barriersConflict(left: DaemonOperationBarrier, right: DaemonOperationBarrier): boolean {
  if (left.kind === "global" || right.kind === "global") return true;
  if (left.kind === "plugin" || right.kind === "plugin")
    return left.kind !== "plugin" || right.kind !== "plugin" || left.pluginId === right.pluginId;
  if (left.kind === "cwd-tree")
    return atOrBelow(left.cwd, right.cwd) || (right.kind === "cwd-tree" && atOrBelow(right.cwd, left.cwd));
  if (right.kind === "cwd-tree") return atOrBelow(right.cwd, left.cwd);
  if (left.kind === "cwd" && right.kind === "cwd") return left.cwd === right.cwd;
  if (left.kind === "session" && right.kind === "session")
    return left.sessionId === right.sessionId;
  const cwd = left.kind === "cwd" ? left.cwd : right.kind === "cwd" ? right.cwd : undefined;
  const session = left.kind === "session" ? left : right.kind === "session" ? right : undefined;
  return !!cwd && !!session && cwd === session.cwd;
}

function atOrBelow(root: string, cwd: string): boolean {
  const fromRoot = relative(root, cwd);
  return fromRoot !== ".." && !fromRoot.startsWith(".." + sep) && !isAbsolute(fromRoot);
}
