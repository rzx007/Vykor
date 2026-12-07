import type { GoalExternalWait, SessionGoal } from "@vykor/domain-contracts/goals";
import type { SessionRecord } from "@vykor/domain-contracts/sessions";
import type { GoalOperations } from "@vykor/services";
import { DaemonOperationUnavailableError, type DaemonOperationGate } from "../../control/daemon-operation-gate.js";
import type { GoalWaitCheck, GoalWaitVerifier } from "./goal-wait-verifier.js";

export type GoalWaitObservationResult = "observe_again" | "settled" | "stopped";

export function sameGoalExternalWait(left: GoalExternalWait, right: GoalExternalWait): boolean {
  return left.goalId === right.goalId && left.objectiveVersion === right.objectiveVersion
    && left.ownerRunId === right.ownerRunId && left.targetRunId === right.targetRunId && left.deadlineAt === right.deadlineAt;
}

/** Timers only: the Goal service owns state changes, transactions and admission. */
export class GoalExternalWaitObserver {
  private readonly waitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  constructor(private readonly deps: {
    goals: Pick<GoalOperations, "getGoal">;
    sessions: { get(sessionId: string): Pick<SessionRecord, "cwd" | "status"> | undefined };
    operationGate: Pick<DaemonOperationGate, "accepting" | "enter">;
    waitVerifier?: Pick<GoalWaitVerifier, "check">;
    onWaitResult: (goalId: string, expectedWait: GoalExternalWait, check: GoalWaitCheck) => GoalWaitObservationResult;
  }) {}

  observe(goal: SessionGoal, attempt = 0): void {
    const wait = goal.wait;
    if (goal.status !== "active" || wait?.kind !== "external" || wait.goalId !== goal.id || !this.deps.waitVerifier) return;
    this.clear(goal.id);
    const delay = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000][Math.min(attempt, 5)]!;
    const timer = setTimeout(() => {
      this.waitTimers.delete(goal.id);
      if (this.check(goal.sessionId, wait) === "observe_again") this.observe(goal, attempt + 1);
    }, delay);
    timer.unref?.();
    this.waitTimers.set(goal.id, timer);
  }

  private check(sessionId: string, wait: GoalExternalWait): GoalWaitObservationResult {
    if (!this.deps.operationGate.accepting) return "stopped";
    const session = this.deps.sessions.get(sessionId);
    if (!session || session.status === "closing" || session.status === "archived") return "stopped";
    let lease;
    try {
      lease = this.deps.operationGate.enter({ sessionId, cwd: session.cwd });
    } catch (error) {
      if (error instanceof DaemonOperationUnavailableError) {
        return error.reason === "blocked" ? "observe_again" : "stopped";
      }
      throw error;
    }
    try {
      const current = this.deps.goals.getGoal(wait.goalId);
      if (!current || current.sessionId !== sessionId || current.status !== "active" || current.objectiveVersion !== wait.objectiveVersion
        || current.wait?.kind !== "external" || !sameGoalExternalWait(current.wait, wait)) return "stopped";
      const check = this.deps.waitVerifier!.check(current.sessionId, current.wait);
      return this.deps.onWaitResult(current.id, current.wait, check);
    } finally {
      lease.release();
    }
  }

  clear(goalId: string): void {
    const timer = this.waitTimers.get(goalId);
    if (timer) clearTimeout(timer);
    this.waitTimers.delete(goalId);
  }
}
