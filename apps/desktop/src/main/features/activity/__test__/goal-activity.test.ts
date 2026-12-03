import { describe, expect, it } from "vitest"
import { createInitialClientState, type SessionGoal } from "@rzx/client"
import { projectScheduledActivity } from "@shared/scheduled-activity-view"
import { projectSessionActivity } from "./activity-fixtures"

const session = {
  id: "session",
  cwd: "D:/work",
  title: "Goal task",
  model: "test",
  status: "running" as const,
  metadata: { desktop: { workspaceMode: "outside_project" } },
  createdAt: 1,
  updatedAt: 1,
}
const run = {
  id: "round",
  sessionId: session.id,
  status: "completed" as const,
  metadata: { goalId: "goal", goalObjectiveVersion: 1 },
  createdAt: 3,
  updatedAt: 4,
}
const goal: SessionGoal = {
  id: "goal",
  sessionId: session.id,
  objective: "Finish the work",
  objectiveVersion: 1,
  revision: 0,
  status: "active",
  maxAutoTurns: 0,
  autoTurnsUsed: 0,
  usage: {
    knownTokens: 0,
    incomplete: false,
    unknownAttempts: 0,
    partialAttempts: 0,
    inFlightAttempts: 0,
    runTimeMs: 0,
    seq: 0,
    updatedAt: 2,
  },
  currentRunId: run.id,
  createdAt: 2,
  updatedAt: 4,
}

function projectionState() {
  const state = createInitialClientState()
  state.buckets[session.id] = {
    session,
    inputs: [],
    messages: [],
    partsByMessageId: {},
    tasks: {},
    attempts: {},
    runs: { [run.id]: run },
    permissions: {},
  }
  return state
}

describe("goal activity projection", () => {
  it("keeps a completed round running until its whole goal finishes", () => {
    const state = projectionState()
    expect(projectSessionActivity(state, session.id, 4, goal)).toMatchObject({
      executionState: "running",
    })
    expect(
      projectSessionActivity(state, session.id, 5, { ...goal, status: "completed" })
    ).toMatchObject({ executionState: "completed" })
  })

  it("identifies a goal question without a permission request", () => {
    expect(
      projectSessionActivity(projectionState(), session.id, 5, {
        ...goal,
        status: "waiting_user",
        wait: {
          kind: "user",
          questionId: "choice",
          question: "Which option?",
          objectiveVersion: 1,
        },
      })
    ).toMatchObject({ executionState: "needs_input", attentionId: "goal:goal:question:choice" })
  })

  it.each(["run_error", "external_failed", "wait_invalid", "wait_timeout"] as const)(
    "reports a goal paused by %s as failed",
    (code) => {
      expect(
        projectSessionActivity(projectionState(), session.id, 5, {
          ...goal,
          status: "paused",
          stopReason: { code, at: 5 },
        })
      ).toMatchObject({ executionState: "failed" })
    }
  )

  it.each([
    "auto_turn_limit",
    "no_progress",
    "startup_recovery",
    "token_budget",
    "usage_unknown",
    "provider_limit",
  ] as const)("requests user attention for a goal paused by %s", (code) => {
    expect(
      projectSessionActivity(projectionState(), session.id, 5, {
        ...goal,
        status: "paused",
        stopReason: { code, at: 5 },
      })
    ).toMatchObject({ executionState: "needs_input", attentionId: expect.any(String) })
  })

  it.each(["user_paused", "user_cancelled", "updating_objective"] as const)(
    "does not report a user stop (%s) as completed or failed",
    (code) => {
      expect(
        projectSessionActivity(projectionState(), session.id, 5, {
          ...goal,
          status: "paused",
          stopReason: { code, at: 5 },
        })
      ).toMatchObject({ executionState: "interrupted" })
    }
  )

  it("requests attention for a blocked goal and suppresses a cancelled goal", () => {
    const state = projectionState()
    expect(
      projectSessionActivity(state, session.id, 5, { ...goal, status: "blocked" })
    ).toMatchObject({ executionState: "needs_input", attentionId: expect.any(String) })
    expect(
      projectSessionActivity(state, session.id, 6, { ...goal, status: "cancelled" })
    ).toMatchObject({ executionState: "interrupted" })
  })

  it("does not revive a resolved approval from the goal's stale wait", () => {
    const state = projectionState()
    expect(
      projectSessionActivity(state, session.id, 5, {
        ...goal,
        status: "waiting_user",
        wait: { kind: "approval", permissionRequestId: "answered" },
      })
    ).toMatchObject({ executionState: "running" })
  })

  it("keeps a real permission ahead of goal state", () => {
    const state = projectionState()
    state.buckets[session.id]!.permissions.pending = {
      id: "pending",
      sessionId: session.id,
      toolName: "AskUser",
      payload: {},
      status: "pending",
      createdAt: 5,
      updatedAt: 5,
    }
    expect(
      projectSessionActivity(state, session.id, 5, { ...goal, status: "completed" })
    ).toMatchObject({ executionState: "needs_input", permissionId: "pending" })
  })

  it.each(["failed", "interrupted"] as const)(
    "preserves a real %s round before goal settlement",
    (status) => {
      const state = projectionState()
      state.buckets[session.id]!.runs[run.id] = { ...run, status }
      expect(projectSessionActivity(state, session.id, 5, goal)).toMatchObject({
        executionState: status,
      })
    }
  )

  it("does not let an old goal override a later ordinary run", () => {
    const state = projectionState()
    state.buckets[session.id]!.runs.later = {
      id: "later",
      sessionId: session.id,
      status: "failed",
      metadata: {},
      createdAt: 6,
      updatedAt: 7,
    }
    expect(
      projectSessionActivity(state, session.id, 7, { ...goal, status: "completed" })
    ).toMatchObject({ executionState: "failed", runId: "later" })
  })

  it("takes the scheduled run identity from the current model run", () => {
    const state = projectionState()
    state.buckets[session.id]!.runs[run.id] = { ...run, metadata: { scheduledRunId: "scheduled" } }
    expect(projectSessionActivity(state, session.id, 5)).toMatchObject({
      scheduled: true,
    })
  })

  it("does not call a skipped scheduled run completed", () => {
    expect(
      projectScheduledActivity(
        {
          id: "scheduled",
          taskId: "task",
          status: "skipped",
          cause: "scheduled",
          scheduledFor: 1,
          unread: true,
          createdAt: 1,
          updatedAt: 2,
        },
        3
      )
    ).toMatchObject({ executionState: "idle" })
  })
})
