import type { SessionRunRecord } from "@vykor/domain-contracts/sessions";

import { SessionRunCoordinator, type EnqueueRunOptions } from "../../../runtime/run-coordinator.js";
import type { SessionRunExecutor } from "./session-run-executor.js";
import type { SessionEventPublisher } from "../transcript/session-event-publisher.js";

export interface SessionRunEngineContext {
  runExecutor: Pick<SessionRunExecutor, "execute">;
  events: Pick<SessionEventPublisher, "checkpoint" | "publishSince">;
  execution: {
    prepareRunExecution(runId: string): boolean;
    recoverRejectedSteer(sessionId: string, input: Parameters<SessionRunCoordinator["steer"]>[1]): string | Promise<string>;
  };
  settleGoalRun?(sessionId: string, runId: string): Promise<void>;
  releaseComputerRun?(runId: string): void;
  hasCapturedCapabilities?(sessionId: string, runId: string): boolean;
}

/** Owns only the in-memory per-session run lanes and their execution lifecycle. */
export class SessionRunEngine {
  private readonly runCoordinator = new SessionRunCoordinator();
  private readonly pendingGoalSettlements = new Map<string, number>();

  readonly runtimeBridge = {
    activeRunId: this.runCoordinator.activeRunId.bind(this.runCoordinator),
    activeRunStartedWithoutCapture: this.runCoordinator.activeRunStartedWithoutCapture.bind(this.runCoordinator),
    queuedRunIds: this.runCoordinator.queuedRunIds.bind(this.runCoordinator),
    hasWork: (sessionId: string, exceptActiveRuns?: ReadonlySet<string>) =>
      this.runCoordinator.hasWork(sessionId, exceptActiveRuns) || this.pendingGoalSettlements.has(sessionId),
    sessionIds: this.runCoordinator.sessionIds.bind(this.runCoordinator),
    interruptSession: this.runCoordinator.interrupt.bind(this.runCoordinator),
    interruptRun: this.runCoordinator.interruptRun.bind(this.runCoordinator),
    interruptQueuedRun: this.runCoordinator.interruptQueuedRun.bind(this.runCoordinator),
    promoteQueuedRun: this.runCoordinator.promoteQueuedRun.bind(this.runCoordinator),
    waitForRun: this.runCoordinator.waitForRun.bind(this.runCoordinator),
    waitForRuns: this.runCoordinator.waitForRuns.bind(this.runCoordinator),
    enqueueRun: this.enqueueRun.bind(this),
    runState: this.runCoordinator.runState.bind(this.runCoordinator),
    steer: this.runCoordinator.steer.bind(this.runCoordinator),
  };

  constructor(private readonly context: SessionRunEngineContext) {}

  /** Independent host work shares cancellation and ordering, without model/Goal settlement. */
  enqueueHostWork(options: Pick<EnqueueRunOptions, "sessionId" | "runId" | "work">): "running" | "queued" {
    return this.runCoordinator.enqueue({ ...options, acceptsSteers: false }).state;
  }

  private enqueueRun(run: SessionRunRecord, inputId: string): "running" | "queued" {
    const hasCapturedCapabilities = this.context.hasCapturedCapabilities;
    const enqueued = this.runCoordinator.enqueue({
      sessionId: run.sessionId,
      runId: run.id,
      ...(hasCapturedCapabilities && { hasCapturedCapabilities: () => hasCapturedCapabilities(run.sessionId, run.id) }),
      work: async (workContext) => {
        await Promise.resolve();
        const beforeStart = this.context.events.checkpoint();
        if (!this.context.execution.prepareRunExecution(run.id)) {
          this.context.events.publishSince(beforeStart);
          return;
        }
        this.context.events.publishSince(beforeStart);
        await this.context.runExecutor.execute({ sessionId: run.sessionId, inputId, runId: run.id }, workContext);
      },
      onSteerRejected: (input) => this.context.execution.recoverRejectedSteer(run.sessionId, input),
    });
    // The Run leaves its lane before Goal settlement, which can dispatch its next Run.
    const pending = this.context.settleGoalRun ? this.pendingGoalSettlements : undefined;
    if (pending) pending.set(run.sessionId, (pending.get(run.sessionId) ?? 0) + 1);
    const tracked = enqueued.promise.catch(() => {}).finally(async () => {
      try {
        this.context.releaseComputerRun?.(run.id);
        await this.context.settleGoalRun?.(run.sessionId, run.id);
      } finally {
        if (pending) {
          const remaining = pending.get(run.sessionId)! - 1;
          if (remaining > 0) pending.set(run.sessionId, remaining);
          else pending.delete(run.sessionId);
        }
      }
    });
    void tracked.catch(() => {});
    this.runCoordinator.trackRunCompletion(run.id, tracked);
    return enqueued.state;
  }
}
