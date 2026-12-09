import { randomUUID } from "node:crypto";
import type { SessionStore } from "@vykor/services";
import type { ExecutionObservationExport, ExecutionObservationFilter } from "../observability/query-models.js";

import type { HookInfo } from "../settings-api.js";
import type { RunControlService } from "../session/execution/run-control-service.js";
import type { AgentPool } from "../agent/agent-pool.js";
import type { ExecutionObservationService } from "../observability/execution-observation-service.js";
import { DaemonOperationUnavailableError, type DaemonClosingLease, type DaemonOperationBarrier, type DaemonOperationGate, type DaemonOperationLease } from "./daemon-operation-gate.js";
import { countByStatus, type VykorRuntimeSnapshot } from "../support.js";
import { buildRuntimeMetricsSnapshot } from "../../shared/runtime-metrics.js";
import { inspectDurableRun, listProjectionDiagnostics } from "./run-inspector.js";

export interface DaemonControlServiceContext {
  store: Pick<SessionStore,
    "conversations" | "runs" | "sessions" | "listSessionTasks" |
    "listProjectionSettlements"
  >;
  permissions: Pick<SessionStore["permissions"], "list">;
  workflows: Pick<SessionStore["workflows"], "listRuns">;
  executionObservations: Pick<ExecutionObservationService, "query">;
  runControl: Pick<RunControlService, "activeRunId" | "hasWork" | "hasActiveRunsForCwd" | "hasAnyActiveRuns" | "queuedRunIds" | "stopAndDrain">;
  agentPool: Pick<
    AgentPool,
    | "configured"
    | "size"
    | "hasActiveWork"
    | "hasActiveWorkForCwd"
    | "hasActiveWorkForSession"
    | "acquireHostedSession"
    | "closeAll"
    | "closeForCwd"
    | "invalidateWarmAgents"
    | "markInstalledPluginsChanged"
    | "ownsInstalledPluginBackend"
    | "scopedPluginMaintenanceState"
    | "pausePluginRefresh"
    | "prepareInstalledPluginStop"
  >;
  operationGate: DaemonOperationGate;
  startedAt: number;
  sseClientCount(): number;
}

/**
 * Daemon 控制面：runtime 快照、按 cwd/全局关闭 runtime、是否有活跃 run、
 * hooks 等检查能力；供 /health、settings/plugin 等路由在写配置前做 barrier。
 */
export class DaemonControlService {
  private readonly runControl;
  private readonly pluginsPendingMaintenance = new Set<string>();

  constructor(private readonly context: DaemonControlServiceContext) {
    this.runControl = context.runControl;
  }

  get runtimeInspectionAvailable(): boolean {
    return this.context.agentPool.configured;
  }

  /** Startup probes must not load historical runs, messages or diagnostic metrics. */
  healthSnapshot() {
    const sessions = this.context.store.sessions.list({ includeArchived: true });
    return {
      startedAt: this.context.startedAt,
      uptimeMs: Date.now() - this.context.startedAt,
      sessionCount: sessions.length,
      activeRunCount: sessions.filter(
        (session) => this.runControl.activeRunId(session.id) !== undefined,
      ).length,
      queuedRunCount: sessions.reduce(
        (count, session) => count + this.runControl.queuedRunIds(session.id).length,
        0,
      ),
    };
  }

  runtimeSnapshot(): VykorRuntimeSnapshot {
    const sessions = this.context.store.sessions.list({ includeArchived: true });
    const runs = sessions.flatMap((session) => this.context.store.runs.listRuns(session.id));
    const tasks = sessions.flatMap((session) => this.context.store.listSessionTasks(session.id));
    const workflows = this.context.workflows.listRuns();
    const permissions = this.context.permissions.list();
    const projectionSettlements = this.context.store.listProjectionSettlements();
    const attempts = runs.flatMap((run) => this.context.store.runs.listRunAttempts(run.id));
    const parts = sessions.flatMap((session) => this.context.store.conversations.listMessageParts(session.id));
    const activeRunCount = sessions.filter(
      (session) => this.runControl.activeRunId(session.id) !== undefined,
    ).length;
    const queuedRunCount = sessions.reduce(
      (count, session) => count + this.runControl.queuedRunIds(session.id).length,
      0,
    );
    const now = Date.now();
    return {
      startedAt: this.context.startedAt,
      uptimeMs: now - this.context.startedAt,
      sessions: { total: sessions.length, byStatus: countByStatus(sessions) },
      runs: { total: runs.length, byStatus: countByStatus(runs) },
      tasks: { total: tasks.length, byStatus: countByStatus(tasks) },
      workflows: {
        total: workflows.length,
        byStatus: countByStatus(workflows),
      },
      permissions: {
        total: permissions.length,
        byStatus: countByStatus(permissions),
      },
      projectionSettlements: {
        total: projectionSettlements.length,
        pending: projectionSettlements.filter(
          (row) => row.status === "pending" || row.status === "retrying",
        ).length,
        byStatus: countByStatus(projectionSettlements),
      },
      sseClientCount: this.context.sseClientCount(),
      warmAgentCount: this.context.agentPool.size,
      coordinator: { activeRunCount, queuedRunCount },
      metrics: buildRuntimeMetricsSnapshot({
        runs,
        attempts,
        parts,
        tasks,
        permissions,
        settlements: projectionSettlements,
        workflows,
      }),
    };
  }

  inspectRun(runId: string, options: { includeContent?: boolean } = {}) {
    return inspectDurableRun(this.context.store, this.context.permissions, this.context.workflows, runId, options.includeContent === true);
  }

  listProjectionDiagnostics(options: { includeContent?: boolean } = {}) {
    return listProjectionDiagnostics(this.context.store, options.includeContent === true);
  }

  queryExecutionObservations(
    filter: ExecutionObservationFilter,
  ): ExecutionObservationExport {
    return this.context.executionObservations.query(filter);
  }

  hasAnyActiveRuns(exceptAppRuns?: ReadonlySet<string>): boolean {
    return this.runControl.hasAnyActiveRuns(exceptAppRuns) || this.context.agentPool.hasActiveWork(exceptAppRuns);
  }

  hasActiveRunsForCwd(cwd: string, exceptAppRuns?: ReadonlySet<string>): boolean {
    return (
      this.runControl.hasActiveRunsForCwd(cwd, exceptAppRuns) ||
      this.context.agentPool.hasActiveWorkForCwd(cwd, exceptAppRuns)
    );
  }

  acquireComposerCatalogUsage(sessionId: string, cwd: string): DaemonOperationLease | undefined {
    const session = this.context.store.sessions.get(sessionId);
    if (!session || session.status === "closing" || session.status === "archived") return undefined;
    try {
      return this.context.operationGate.enter({ sessionId: session.id, cwd: session.cwd || cwd });
    } catch (error) {
      if (!(error instanceof DaemonOperationUnavailableError)) throw error;
      return undefined;
    }
  }

  acquireGlobalMutation(): DaemonOperationLease | undefined {
    return this.context.operationGate.tryEnterBarrier(
      { kind: "global" },
      () => !this.hasAnyActiveRuns(),
      {
        operationId: randomUUID(),
        operationName: "全局运行时维护",
        startedAt: Date.now(),
      },
    );
  }

  acquireCwdMutation(cwd: string): DaemonOperationLease | undefined {
    return this.context.operationGate.tryEnterBarrier(
      { kind: "cwd", cwd },
      () => !this.hasActiveRunsForCwd(cwd),
      {
        operationId: randomUUID(),
        operationName: "工作区运行时维护",
        startedAt: Date.now(),
      },
    );
  }

  acquirePluginMaintenance(
    barrier: Extract<DaemonOperationBarrier, { kind: "global" | "cwd" | "session" }>,
    targetAppRuns: ReadonlySet<string>,
  ): DaemonClosingLease | undefined {
    const isIdle = () => {
      switch (barrier.kind) {
        case "global": return !this.hasAnyActiveRuns(targetAppRuns);
        case "cwd": return !this.hasActiveRunsForCwd(barrier.cwd, targetAppRuns);
        case "session": return !this.runControl.hasWork(barrier.sessionId, targetAppRuns) &&
          !this.context.agentPool.hasActiveWorkForSession(barrier.sessionId, targetAppRuns);
      }
    };
    return this.context.operationGate.tryEnterDrainingBarrier(
      barrier,
      ({ appRunId }) => appRunId !== undefined && targetAppRuns.has(appRunId),
      isIdle,
      { operationId: randomUUID(), operationName: "插件维护", startedAt: Date.now() },
    );
  }

  async closeAllRuntimes(): Promise<void> {
    await this.context.agentPool.closeAll();
  }

  async closeRuntimesForCwd(cwd: string): Promise<void> {
    await this.context.agentPool.closeForCwd(cwd);
  }

  async invalidateRuntimes(): Promise<void> {
    await this.context.agentPool.invalidateWarmAgents();
  }

  markInstalledPluginsChanged(): void {
    this.context.agentPool.markInstalledPluginsChanged();
  }

  ownsInstalledPluginBackend(pluginId: string): boolean {
    return this.context.agentPool.ownsInstalledPluginBackend(pluginId);
  }

  isPluginMaintenancePending(pluginId: string): boolean {
    return this.pluginsPendingMaintenance.has(pluginId);
  }

  pendingPluginIds(): readonly string[] {
    return [...this.pluginsPendingMaintenance];
  }

  async acquireInstalledPluginReplacement(
    pluginId: string,
    blockAppAuthority: () => (() => void) | undefined,
    verifyCurrent: () => Promise<void>,
  ): Promise<DaemonOperationLease | undefined> {
    const state = this.context.agentPool.scopedPluginMaintenanceState(pluginId);
    if (state === "busy") return;
    const scoped = state === "idle";
    const barrier = scoped
      ? this.context.operationGate.tryEnterBarrier({ kind: "plugin", pluginId }, () => true)
      : this.acquireGlobalMutation();
    if (!barrier) return undefined;
    const alreadyPending = this.pluginsPendingMaintenance.has(pluginId);
    this.pluginsPendingMaintenance.add(pluginId);
    const resumeRefresh = this.context.agentPool.pausePluginRefresh();
    let started = false;
    let stopped = false;
    let releaseApps: (() => void) | undefined;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      try {
        if (stopped || (!started && !alreadyPending)) this.pluginsPendingMaintenance.delete(pluginId);
        if (stopped) this.markInstalledPluginsChanged();
        releaseApps?.();
      } finally {
        barrier.release();
        resumeRefresh();
      }
    };
    try {
      const stop = await this.context.agentPool.prepareInstalledPluginStop(pluginId, scoped);
      if (stop) {
        await verifyCurrent();
        releaseApps = blockAppAuthority();
        started = true;
        await stop();
        stopped = true;
        return { release };
      }
    } catch (error) {
      release();
      throw error;
    }
    release();
  }

  async shutdown(): Promise<void> {
    // Seal admission synchronously, then cancel work that owns lifetime leases.
    const drained = this.context.operationGate.beginShutdown();
    const failures: unknown[] = [];
    try {
      await this.runControl.stopAndDrain();
    } catch (error) {
      failures.push(error);
    }
    await drained;
    // In-flight admission may have enqueued work after the first cancellation scan.
    try {
      await this.runControl.stopAndDrain();
    } catch (error) {
      failures.push(error);
    }
    try {
      await this.context.agentPool.closeAll();
    } catch (error) {
      failures.push(error);
    } finally {
      this.context.operationGate.markClosed();
    }
    throwFailures(failures, "Daemon shutdown failed");
  }

  sessionExists(sessionId: string): boolean {
    return this.context.store.sessions.get(sessionId) !== undefined;
  }

  async inspectRuntimeHooks(sessionId: string): Promise<HookInfo[]> {
    const session = this.context.store.sessions.get(sessionId);
    if (!session) return [];
    const lease = this.context.operationGate.enter({
      sessionId,
      cwd: session.cwd,
    });
    try {
      const {host} = await this.context.agentPool.acquireHostedSession(sessionId);
      return (host?.inspect().hooks ?? []).map((hook) => ({ ...hook, origin: "runtime" as const }));
    } finally {
      lease.release();
    }
  }
}

function throwFailures(failures: unknown[], message: string): void {
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, message);
}
