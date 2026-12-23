import type { HostedAgent, NodeAgentHost } from "@vykor/agent-runtime";
import {
  createCompactContextProvider,
  type VykorAgent,
} from "@vykor/agent-runtime";
import type { CompactContextSection } from "@vykor/core";
import type { SessionMessagePartRecord, SessionMessageRecord, SessionRecord } from "@vykor/domain-contracts/sessions";

import type { LoadDaemonAgent } from "../../daemon/daemon-agent.js";

export interface AgentPoolSessionQueries {
  getSession(sessionId: string): SessionRecord | undefined;
  listSessions(options?: {
    cwd?: string;
    includeArchived?: boolean;
  }): SessionRecord[];
  listMessages(sessionId: string): SessionMessageRecord[];
  listMessageParts(sessionId: string): SessionMessagePartRecord[];
}

export interface AgentPoolContext {
  store?: AgentPoolSessionQueries;
  sessionQueries?: AgentPoolSessionQueries;
  loadAgent?: LoadDaemonAgent;
  supplementalSections?(
    sessionId: string,
  ): CompactContextSection[] | Promise<CompactContextSection[]>;
  sessionMemory?(sessionId: string): string | Promise<string>;
  isSessionExternallyOwned?(sessionId: string): boolean;
  /** Host opt-in: idle warm roots expire after this duration; absent/0 disables. */
  idleTimeoutMs?: number;
  /** Includes queued input, approvals/questions, background work and run cleanup. */
  hasSessionWork?(sessionId: string): boolean;
  /** Atomically excludes normal session operations and verifies the daemon owner. */
  enterIdleEviction?(
    sessionId: string,
    isIdle: () => boolean,
  ): { release(): void } | undefined;
  onIdleEvictionError?(error: unknown, sessionId: string): void;
  onBackendCleanupPending?(error: unknown, sessionId: string): void;
  onPluginRefreshError?(error: unknown, sessionId: string): void;
}

interface AgentPoolEntry {
  cwd: string;
  promise: Promise<VykorAgent>;
  agent?: VykorAgent;
  host?: NodeAgentHost;
  restoreHistory?: Awaited<ReturnType<LoadDaemonAgent>>["restoreHistory"];
  historyInvalidation?: symbol;
  historyRestore?: Promise<void>;
  state: "active" | "closing" | "cleanup_failed";
  closePromise?: Promise<void>;
  /** Soft settings changed while this agent was busy; close once idle. */
  stale?: boolean;
  runBorrows: Set<RunBorrow>;
  installedPluginsRevision: number;
  pluginRefresh?: Promise<void>;
  publishPluginRefresh?: () => void;
  generation: number;
  idleSince?: number;
  /** Failed idle cleanup retains the resource owner until a confirmed close. */
  retainOnCloseFailure?: boolean;
  /** The Agent is closed, but a backend it still owns may be running. */
  retryBackendCleanup?: () => Promise<void>;
  backendCleanupDeferred?: true;
}

interface RetiredBackend {
  sessionId: string;
  cwd: string;
  pluginIds?: readonly string[];
  retry: () => Promise<void>;
  attempt?: Promise<void>;
}

type RunBorrow = { kind: "model" } | { kind: "app"; runId: string };
type Acquisition = { kind: "read" } | RunBorrow;

/** One warm framework agent per pool-owned durable session; live children stay framework-owned. */
export class AgentPool {
  private readonly agents = new Map<string, AgentPoolEntry>();
  private readonly retiredBackends = new Set<RetiredBackend>();
  private readonly sessionQueries: AgentPoolSessionQueries;
  private installedPluginsRevision = 0;
  private pluginRefreshPauses = 0;
  private idleTimer?: ReturnType<typeof setInterval>;
  private idleSweepRunning = false;
  private idleEvictionStopped = false;
  private readonly idleTimeoutMs: number;

  constructor(private readonly context: AgentPoolContext) {
    const queries = context.sessionQueries ?? context.store;
    if (!queries) {
      throw new Error("AgentPool requires sessionQueries");
    }
    this.sessionQueries = queries;
    this.idleTimeoutMs = context.idleTimeoutMs ?? 0;
    if (!Number.isFinite(this.idleTimeoutMs) || this.idleTimeoutMs < 0)
      throw new Error("AgentPool idleTimeoutMs must be a finite non-negative number");
    if (this.idleTimeoutMs > 0) {
      this.idleTimer = setInterval(() => {
        void this.evictIdleAgents();
      }, Math.min(30_000, this.idleTimeoutMs));
      this.idleTimer.unref?.();
    }
  }

  /** Daemon shutdown stops the timer before draining operations and closing roots. */
  stopIdleEviction(): void {
    this.idleEvictionStopped = true;
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = undefined;
  }

  get configured(): boolean {
    return this.context.loadAgent !== undefined;
  }

  peekHost(sessionId: string, touch = false): NodeAgentHost | undefined {
    const entry = this.agents.get(sessionId);
    if (entry?.state !== "active") return undefined;
    if (touch) {
      entry.generation++;
      entry.idleSince = undefined;
    }
    return entry.host;
  }

  get size(): number {
    return this.agents.size;
  }

  hasActiveWork(exceptAppRuns?: ReadonlySet<string>): boolean {
    return [...this.agents.values()].some((entry) =>
      this.entryHasActiveWork(entry, exceptAppRuns),
    );
  }

  hasActiveWorkForSession(sessionId: string, exceptAppRuns?: ReadonlySet<string>): boolean {
    const entry = this.agents.get(sessionId);
    return entry ? this.entryHasActiveWork(entry, exceptAppRuns) : false;
  }

  hasActiveWorkForCwd(cwd: string, exceptAppRuns?: ReadonlySet<string>): boolean {
    return this.sessionQueries
      .listSessions({ cwd, includeArchived: true })
      .some((session) => this.hasActiveWorkForSession(session.id, exceptAppRuns));
  }

  async warm(sessionId: string): Promise<void> {
    if (
      !this.configured ||
      this.agents.has(sessionId) ||
      this.context.isSessionExternallyOwned?.(sessionId)
    )
      return;
    const session = this.sessionQueries.getSession(sessionId);
    if (
      !session ||
      session.status === "closing" ||
      session.status === "archived"
    )
      return;
    await this.acquireSession(sessionId).catch(() => {});
  }

  async get(sessionId: string): Promise<VykorAgent | undefined> {
    const entry = this.agents.get(sessionId);
    return entry?.state === "active" ? await entry.promise : undefined;
  }

  async acquireHostedSession(sessionId: string): Promise<HostedAgent> {
    const agent = await this.acquireSession(sessionId);
    const entry = this.agents.get(sessionId);
    if (entry?.agent !== agent)
      throw new Error(`Agent runtime generation changed: ${sessionId}`);
    return { agent, host: entry.host };
  }

  /** Keep the acquired instance alive while a Run prepares and uses it. */
  async acquireHostedSessionForRun(sessionId: string, owner: RunBorrow = { kind: "model" }):
    Promise<HostedAgent & { release(): void; close(): Promise<void>; restoreHistory?(): Promise<void> }> {
    const borrow = { ...owner };
    const entry = await this.acquire(sessionId, borrow);
    const release = () => {
      if (entry.runBorrows.delete(borrow)) this.refreshWarmPlugins(sessionId, entry);
    };
    try {
      const agent = await entry.promise;
      if (this.agents.get(sessionId) !== entry || entry.state !== "active")
        throw new Error(`Agent runtime generation changed: ${sessionId}`);
      return {
        agent,
        host: entry.host,
        release,
        ...(entry.restoreHistory && { restoreHistory: () => this.restoreHistory(sessionId, entry) }),
        close: async () => {
          entry.runBorrows.delete(borrow);
          if (this.agents.get(sessionId) === entry) await this.retire(sessionId);
        },
      };
    } catch (error) {
      release();
      throw error;
    }
  }

  async getHosted(sessionId: string): Promise<HostedAgent | undefined> {
    const agent = await this.get(sessionId);
    const entry = this.agents.get(sessionId);
    return agent && entry?.state === "active" && entry.agent === agent
      ? { agent, host: entry.host }
      : undefined;
  }

  async acquireSession(sessionId: string): Promise<VykorAgent> {
    return await (await this.acquire(sessionId)).promise;
  }

  /** A transcript edit replaces stored messages before the next Agent operation. */
  invalidateHistory(sessionId: string): void {
    const entry = this.agents.get(sessionId);
    if (entry?.state === "active") entry.historyInvalidation = Symbol();
  }

  private async restoreHistory(sessionId: string, entry: AgentPoolEntry): Promise<void> {
    const session = this.sessionQueries.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    if (!entry.restoreHistory) throw new Error(`Agent history restore unavailable: ${sessionId}`);
    await entry.restoreHistory({
      session,
      history: this.sessionQueries.listMessages(sessionId),
      parts: this.sessionQueries.listMessageParts(sessionId),
    });
  }

  private async restoreEditedHistory(sessionId: string, entry: AgentPoolEntry): Promise<void> {
    while (entry.historyInvalidation && entry.state === "active") {
      const invalidation = entry.historyInvalidation;
      await (entry.historyRestore ??= this.restoreHistory(sessionId, entry)
        .then(() => {
          if (entry.historyInvalidation === invalidation) entry.historyInvalidation = undefined;
        })
        .finally(() => { entry.historyRestore = undefined; }));
    }
  }

  private async acquire(sessionId: string, acquisition: Acquisition = { kind: "read" }): Promise<AgentPoolEntry> {
    if (!this.configured) throw new Error("Agent runtime is not configured");
    if (this.context.isSessionExternallyOwned?.(sessionId)) {
      throw new Error(
        `Session runtime is owned by a live child agent: ${sessionId}`,
      );
    }
    const current = this.sessionQueries.getSession(sessionId);
    if (!current) throw new Error(`Session not found: ${sessionId}`);
    if (current.status === "closing" || current.status === "archived") {
      throw new Error(`Session runtime is not available: ${sessionId}`);
    }
    const existing = this.agents.get(sessionId);
    if (existing?.state === "active") {
      existing.generation++;
      existing.idleSince = undefined;
      if (!existing.agent) {
        await existing.promise;
        return await this.acquire(sessionId, acquisition);
      }
      if (existing.stale && !this.entryHasActiveWork(existing)) {
        await this.retire(sessionId);
        return await this.acquire(sessionId, acquisition);
      }
      if (acquisition.kind !== "read") existing.runBorrows.add(acquisition);
      // An asynchronous handoff can append a message while the source is still streaming.
      if (existing.historyInvalidation && existing.agent.state === "idle") {
        try {
          await this.restoreEditedHistory(sessionId, existing);
        } catch (error) {
          if (acquisition.kind !== "read") existing.runBorrows.delete(acquisition);
          throw error;
        }
        if (existing.state !== "active" || this.agents.get(sessionId) !== existing) {
          if (acquisition.kind !== "read") existing.runBorrows.delete(acquisition);
          return await this.acquire(sessionId, acquisition);
        }
      }
      return existing;
    }
    if (existing?.closePromise || existing?.state === "cleanup_failed") {
      await this.retire(sessionId);
      return await this.acquire(sessionId, acquisition);
    }

    const entry = {
      cwd: current.cwd, state: "active" as const, generation: 0, runBorrows: new Set<RunBorrow>(),
      installedPluginsRevision: this.installedPluginsRevision,
    } as AgentPoolEntry;
    const promise = this.create(
      current,
      this.sessionQueries.listMessages(sessionId),
      this.sessionQueries.listMessageParts(sessionId),
      entry,
    ).catch((error) => {
      if (entry.state === "active" && this.agents.get(sessionId) === entry)
        this.agents.delete(sessionId);
      throw error;
    });
    entry.promise = promise;
    this.agents.set(sessionId, entry);
    await promise;
    return await this.acquire(sessionId, acquisition);
  }

  /** Release the session's execution slot after the Agent shuts down. Backend exit can be confirmed later. */
  async retire(sessionId: string): Promise<void> {
    const entry = this.agents.get(sessionId);
    if (!entry) return;
    try {
      await this.closeEntry(sessionId, entry);
    } catch (error) {
      if (!entry.backendCleanupDeferred) throw error;
    }
  }

  /** Maintenance requires both the active Agent and retired backends to be closed. */
  async close(sessionId: string): Promise<void> {
    const entry = this.agents.get(sessionId);
    if (entry) await this.closeEntry(sessionId, entry);
    await this.confirmRetiredBackends(backend => backend.sessionId === sessionId);
  }

  private async closeEntry(sessionId: string, entry: AgentPoolEntry): Promise<void> {
    if (entry.closePromise) return await entry.closePromise;
    entry.state = "closing";
    entry.closePromise = Promise.resolve().then(async () => {
      try {
        if (entry.retryBackendCleanup) {
          await entry.retryBackendCleanup();
          return;
        }
        const agent = entry.agent ?? await entry.promise.catch(() => undefined);
        if (!agent) return;
        if (entry.historyRestore) await entry.historyRestore.catch(() => {});
        if (entry.pluginRefresh) await entry.pluginRefresh.catch(() => {});
        await agent.close();
      } catch (error) {
        const retry = entry.agent?.state === "closed" && entry.host?.plugins.pendingBackendCleanup?.(error);
        if (retry) {
          this.retiredBackends.add({
            sessionId, cwd: entry.cwd, pluginIds: entry.host?.plugins.ownedInstalledPluginIds?.(), retry,
          });
          entry.backendCleanupDeferred = true;
          this.context.onBackendCleanupPending?.(error, sessionId);
        } else {
          entry.retryBackendCleanup ??= entry.host?.plugins.pendingBackendCleanup?.();
          if (entry.retainOnCloseFailure || entry.retryBackendCleanup) {
            entry.state = "cleanup_failed";
            entry.closePromise = undefined;
          }
        }
        throw error;
      } finally {
        if (entry.state === "closing") {
          entry.agent = undefined;
          if (this.agents.get(sessionId) === entry) this.agents.delete(sessionId);
        }
      }
    });
    await entry.closePromise;
  }

  async closeForCwd(cwd: string): Promise<void> {
    const sessions = this.sessionQueries.listSessions({ cwd, includeArchived: true });
    const sessionIds = new Set(sessions.map(session => session.id));
    for (const backend of this.retiredBackends) {
      if (backend.cwd === cwd) sessionIds.add(backend.sessionId);
    }
    await this.closeSessions([...sessionIds], `Agent pool cleanup failed for cwd: ${cwd}`);
  }

  async closeAll(): Promise<void> {
    const sessionIds = new Set(this.agents.keys());
    for (const backend of this.retiredBackends) sessionIds.add(backend.sessionId);
    await this.closeSessions([...sessionIds], "Agent pool cleanup failed");
  }

  markInstalledPluginsChanged(): void {
    this.installedPluginsRevision++;
    for (const [sessionId, entry] of this.agents) this.refreshWarmPlugins(sessionId, entry);
  }

  /** Pause installation discovery until the maintenance leases finish committing. */
  pausePluginRefresh(): () => void {
    this.pluginRefreshPauses++;
    return () => {
      this.pluginRefreshPauses--;
      if (this.pluginRefreshPauses === 0)
        for (const [sessionId, entry] of this.agents) this.refreshWarmPlugins(sessionId, entry);
    };
  }

  private refreshWarmPlugins(sessionId: string, entry: AgentPoolEntry): void {
    if (this.pluginRefreshPauses || entry.state !== "active" || entry.stale || entry.agent?.state !== "idle" ||
        entry.runBorrows.size || entry.pluginRefresh) return;
    const publish = entry.publishPluginRefresh;
    if (publish) {
      entry.publishPluginRefresh = undefined;
      try {
        publish();
      } catch (error) {
        this.reportPluginRefreshError(error, sessionId);
        return;
      }
    }

    const revision = this.installedPluginsRevision;
    const plugins = entry.host?.plugins;
    if (entry.installedPluginsRevision === revision || !plugins?.refreshInstalledPlugins) return;
    entry.pluginRefresh = Promise.resolve()
      .then(() => plugins.refreshInstalledPlugins!())
      .then(commit => {
        entry.publishPluginRefresh = () => {
          commit?.();
          entry.installedPluginsRevision = revision;
        };
      })
      .catch(error => this.reportPluginRefreshError(error, sessionId))
      .finally(() => {
        entry.pluginRefresh = undefined;
        // Publish only between turns. Retry a failed revision on the next release or change.
        if (entry.publishPluginRefresh || revision !== this.installedPluginsRevision)
          this.refreshWarmPlugins(sessionId, entry);
      });
  }

  private reportPluginRefreshError(error: unknown, sessionId: string): void {
    try { this.context.onPluginRefreshError?.(error, sessionId); } catch {}
  }

  ownsInstalledPluginBackend(pluginId: string): boolean {
    return [...this.retiredBackends].some(backend => backend.pluginIds?.includes(pluginId) ?? true) ||
      [...this.agents.values()].some(entry => entry.host?.plugins.ownedInstalledPluginIds?.().includes(pluginId)
        ?? entry.state === "cleanup_failed");
  }

  scopedPluginMaintenanceState(pluginId: string): "idle" | "busy" | "unsupported" {
    for (const entry of this.agents.values()) {
      if (entry.state !== "active") return "unsupported";
      if (!entry.agent || entry.pluginRefresh || entry.publishPluginRefresh) return "busy";
      const plugins = entry.host?.plugins;
      if (!plugins?.supportsScopedMaintenance?.(pluginId) || !plugins.isScopedMaintenanceBusy)
        return "unsupported";
      if (plugins.isScopedMaintenanceBusy(pluginId)) return "busy";
    }
    return "idle";
  }

  /** Check every warm host before stopping any backend under the maintenance gate. */
  async prepareInstalledPluginStop(pluginId: string, scoped = false): Promise<(() => Promise<void>) | undefined> {
    const entries = [...this.agents];
    if (!scoped) {
      await Promise.all(entries.map(([, entry]) => entry.pluginRefresh));
      const ready = await Promise.all(entries.map(([, entry]) =>
        entry.state === "active" && entry.host?.plugins.stopInstalledPlugin
          ? entry.host.plugins.canStopInstalledPlugin?.(pluginId) ?? true : true,
      ));
      if (ready.includes(false)) return undefined;
    }
    return async () => {
      const results = await Promise.allSettled([
        this.confirmRetiredBackends(backend => backend.pluginIds?.includes(pluginId) ?? true),
        ...entries.map(async ([sessionId, entry]) => {
          if (this.agents.get(sessionId) !== entry) return;
          if (entry.state === "active") await entry.host?.plugins.stopInstalledPlugin?.(pluginId, scoped);
          else if (entry.closePromise || entry.retryBackendCleanup) await this.closeEntry(sessionId, entry);
        }),
      ]);
      const failure = results.find(result => result.status === "rejected");
      if (failure) throw failure.reason;
    };
  }

  /**
   * Drop idle warm agents immediately; mark busy ones so they recreate after the
   * current run. Used when soft settings change mid-flight.
   */
  async invalidateWarmAgents(): Promise<void> {
    const idleSessionIds: string[] = [];
    for (const [sessionId, entry] of this.agents) {
      if (this.entryHasActiveWork(entry)) {
        entry.stale = true;
      } else {
        idleSessionIds.push(sessionId);
      }
    }
    if (idleSessionIds.length === 0) return;
    await this.closeSessions(
      idleSessionIds,
      "Agent pool soft invalidation failed",
    );
  }

  async closeIfStale(sessionId: string): Promise<void> {
    const entry = this.agents.get(sessionId);
    if (entry?.state !== "active" || !entry.stale) return;
    if (this.entryHasActiveWork(entry)) return;
    await this.retire(sessionId);
  }

  private async create(
    session: SessionRecord,
    history: SessionMessageRecord[],
    parts: SessionMessagePartRecord[],
    entry: AgentPoolEntry,
  ): Promise<VykorAgent> {
    const loadAgent = this.context.loadAgent;
    if (!loadAgent) throw new Error("Agent runtime is not configured");
    const hosted = await loadAgent({ session, history, parts });
    const agent = hosted.agent;
    entry.host = hosted.host;
    entry.restoreHistory = hosted.restoreHistory;
    if (this.context.supplementalSections || this.context.sessionMemory) {
      agent.setCompactContextProvider(
        createCompactContextProvider({
          ...(this.context.supplementalSections
            ? {
                supplementalSections: () =>
                  this.context.supplementalSections!(session.id),
              }
            : {}),
          ...(this.context.sessionMemory
            ? { sessionMemory: () => this.context.sessionMemory!(session.id) }
            : {}),
        }),
      );
    }
    entry.agent = agent;
    this.refreshWarmPlugins(session.id, entry);
    return agent;
  }

  private entryHasActiveWork(entry: AgentPoolEntry, exceptAppRuns?: ReadonlySet<string>): boolean {
    if (entry.state === "cleanup_failed" && entry.retryBackendCleanup) return false;
    if (entry.state !== "active" || !entry.agent) return true;
    const onlyDrainingApps = !!exceptAppRuns && entry.runBorrows.size > 0 &&
      [...entry.runBorrows].every(borrow => borrow.kind === "app" && exceptAppRuns.has(borrow.runId));
    if (entry.runBorrows.size > 0 && !onlyDrainingApps) return true;
    // App calls use the Agent's maintenance state. Other Server maintenance holds a separate gate lease.
    if (entry.agent.state !== "idle" && !(onlyDrainingApps && entry.agent.state === "maintaining")) return true;
    return entry.agent.children
      .list()
      .some(
        (child) =>
          child.state === "starting" ||
          child.state === "running" ||
          child.state === "closing",
      );
  }

  private sessionIsIdle(sessionId: string, entry: AgentPoolEntry): boolean {
    return entry.state === "active" && this.agents.get(sessionId) === entry && !entry.pluginRefresh &&
      !this.context.isSessionExternallyOwned?.(sessionId) &&
      !this.context.hasSessionWork?.(sessionId) &&
      this.sessionQueries.getSession(sessionId)?.status === "idle" &&
      !this.entryHasActiveWork(entry);
  }

  private async evictIdleAgents(): Promise<void> {
    if (this.idleEvictionStopped || this.idleSweepRunning) return;
    this.idleSweepRunning = true;
    const pendingCleanup = this.confirmRetiredBackends().catch(() => {});
    try {
      for (const [sessionId, entry] of this.agents) {
        try {
          if (!this.sessionIsIdle(sessionId, entry)) {
            entry.idleSince = undefined;
            continue;
          }
          const generation = entry.generation;
          // The framework also checks maintenance and retained descendants.
          // An async check cannot reserve this instance: recheck its generation.
          if (!entry.agent?.canSuspend || !await entry.agent.canSuspend()) {
            entry.idleSince = undefined;
            continue;
          }
          const jobs = await entry.host?.jobs.list({ sessionId, includeFinished: false });
          if (jobs && (jobs.jobs.length > 0 || jobs.errors.length > 0)) {
            entry.idleSince = undefined;
            continue;
          }
          if (this.idleEvictionStopped || generation !== entry.generation || !this.sessionIsIdle(sessionId, entry)) continue;
          const now = Date.now();
          entry.idleSince ??= now;
          if (now - entry.idleSince < this.idleTimeoutMs) continue;
          const isIdle = () => !this.idleEvictionStopped && generation === entry.generation && this.sessionIsIdle(sessionId, entry);
          const lease = this.context.enterIdleEviction
            ? this.context.enterIdleEviction(sessionId, isIdle)
            : isIdle() ? { release() {} } : undefined;
          if (!lease) continue;
          try {
            if (!isIdle()) continue;
            entry.retainOnCloseFailure = true;
            await this.retire(sessionId);
          } finally {
            lease.release();
          }
        } catch (error) {
          // A host logger must not turn timer cleanup into an unhandled rejection.
          try { this.context.onIdleEvictionError?.(error, sessionId); } catch {}
        }
      }
    } finally {
      await pendingCleanup;
      this.idleSweepRunning = false;
    }
  }

  private async confirmRetiredBackends(include: (backend: RetiredBackend) => boolean = () => true): Promise<void> {
    const settled = await Promise.allSettled([...this.retiredBackends].filter(include).map(backend =>
      backend.attempt ??= Promise.resolve().then(backend.retry).then(() => {
        this.retiredBackends.delete(backend);
      }).finally(() => { backend.attempt = undefined; }),
    ));
    const failure = settled.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
  }

  private async closeSessions(
    sessionIds: string[],
    message: string,
  ): Promise<void> {
    const settled = await Promise.allSettled(
      sessionIds.map((sessionId) => this.close(sessionId)),
    );
    const failures = settled
      .filter(
        (result): result is PromiseRejectedResult =>
          result.status === "rejected",
      )
      .map((result) => result.reason);
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, message);
  }
}
