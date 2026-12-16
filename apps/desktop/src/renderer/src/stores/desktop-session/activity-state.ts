import type {
  DesktopActivityUpdate,
  DesktopSessionActivity,
  DesktopScheduledActivity,
} from "@shared/activity-types"

export interface ActivityState {
  cursor: number
  libraryID?: string
  scheduledLibraryID?: string
  scheduledCursor?: number
  scheduledInitialized?: boolean

  initialized: boolean
  firstStartup: boolean

  sessions: Record<string, DesktopSessionActivity>

  scheduledRuns: Record<string, DesktopScheduledActivity>
  deletedTaskSeqById: Record<string, number>
  deletedSessionSeqById: Record<string, number>
  lastDeletedTaskId?: string

  readSeqBySessionId: Record<string, number>

  lastObservedCursor: number

}

export function createActivityState(
  persisted?: Partial<
    Pick<ActivityState, "lastObservedCursor" | "readSeqBySessionId">
  >
): ActivityState {
  return {
    cursor: 0,
    initialized: false,
    firstStartup:
      (persisted?.lastObservedCursor ?? 0) === 0 &&
      Object.keys(persisted?.readSeqBySessionId ?? {}).length === 0,
    sessions: {},
    scheduledRuns: {},
    deletedTaskSeqById: {},
    deletedSessionSeqById: {},

    readSeqBySessionId: persisted?.readSeqBySessionId ?? {},

    lastObservedCursor: persisted?.lastObservedCursor ?? 0,

  }
}

export function markSessionRead(state: ActivityState, sessionId: string): ActivityState {
  const activity = state.sessions[sessionId]

  if (!activity) return state

  return {
    ...state,

    readSeqBySessionId: {
      ...state.readSeqBySessionId,

      [sessionId]: Math.max(state.readSeqBySessionId[sessionId] ?? 0, activity.activitySeq),
    },

    sessions: { ...state.sessions, [sessionId]: { ...activity, attentionState: "read" } },
  }
}

export function acceptSidebarRow(state: ActivityState, sessionId: string, readCursor: number): boolean {
  return (state.deletedSessionSeqById[sessionId] ?? 0) <= readCursor ||
    Object.hasOwn(state.sessions, sessionId)
}

export function forgetSessionActivity(
  state: ActivityState,
  deleted: ReadonlySet<string>
): ActivityState {
  return {
    ...state,
    sessions: Object.fromEntries(Object.entries(state.sessions).filter(([id]) => !deleted.has(id))),
    readSeqBySessionId: Object.fromEntries(
      Object.entries(state.readSeqBySessionId).filter(([id]) => !deleted.has(id))
    ),
  }
}

function isResult(state: DesktopSessionActivity["executionState"]): boolean {
  return (
    state === "completed" ||
    state === "failed" ||
    state === "interrupted" ||
    state === "needs_input"
  )
}

export function applyActivityUpdate(
  state: ActivityState,
  update: DesktopActivityUpdate,
  activeSessionId: string | null
): ActivityState {
  const scheduledOnly = update.source === "scheduled"
  const scopedOnly = update.source === "scoped-session"
  const cursor = scheduledOnly ? state.scheduledCursor ?? 0 : state.cursor
  const initialized = scheduledOnly ? state.scheduledInitialized : state.initialized
  const mergeFirstBaseline =
    update.delivery === "baseline" && !initialized && update.cursor <= cursor
  if (update.cursor < cursor && !mergeFirstBaseline) {
    return state
  }

  if (initialized && update.cursor === cursor && update.delivery !== "baseline") {
    return state
  }

  const firstBaseline = update.delivery === "baseline" && !state.initialized && state.firstStartup

  const sessions =
    !scheduledOnly && update.delivery === "baseline" && !mergeFirstBaseline
      ? ({} as ActivityState["sessions"])
      : { ...state.sessions }

  const scheduledRuns =
    !scopedOnly && update.delivery === "baseline" && !mergeFirstBaseline
      ? ({} as ActivityState["scheduledRuns"])
      : { ...state.scheduledRuns }
  const deletedTaskSeqById = { ...state.deletedTaskSeqById }
  if (update.removedTaskId) {
    deletedTaskSeqById[update.removedTaskId] = update.cursor
    for (const [runId, item] of Object.entries(scheduledRuns)) {
      if (item.taskId === update.removedTaskId) delete scheduledRuns[runId]
    }
  }

  const readSeqBySessionId = { ...state.readSeqBySessionId }
  const deletedSessionSeqById = { ...state.deletedSessionSeqById }
  for (const id of update.removedSessionIds ?? []) {
    deletedSessionSeqById[id] = update.cursor
    delete sessions[id]
    delete readSeqBySessionId[id]
  }
  for (const id of update.outsideScopeSessionIds ?? []) {
    deletedSessionSeqById[id] = update.cursor
    delete sessions[id]
  }

  for (const activity of update.sessions) {
    const id = activity.session.id
    if ((deletedSessionSeqById[id] ?? 0) > update.cursor) continue
    if (mergeFirstBaseline && sessions[id]) continue

    const previous = sessions[id]

    const active = id === activeSessionId

    const significant =
      isResult(activity.executionState) ||
      (update.delivery === "baseline" && activity.activitySeq > 0) ||
      (update.eventType === "session.message.created" &&
        Boolean(activity.session.metadata["externalConversation"]))

    if (
      firstBaseline ||
      (update.delivery === "baseline" && readSeqBySessionId[id] === undefined) ||
      active ||
      (!previous && !significant && update.delivery !== "baseline")
    ) {
      readSeqBySessionId[id] = Math.max(readSeqBySessionId[id] ?? 0, activity.activitySeq)
    }

    const unread =
      (significant || previous?.attentionState === "unread") &&
      !active &&
      activity.activitySeq > (readSeqBySessionId[id] ?? 0)

    sessions[id] = { ...activity, attentionState: unread ? "unread" : "read" }

  }

  for (const activity of update.scheduled) {
    if ((deletedTaskSeqById[activity.taskId] ?? 0) > activity.activitySeq) continue
    if (mergeFirstBaseline && scheduledRuns[activity.run.id]) continue
    scheduledRuns[activity.run.id] = {
      ...activity,
      attentionState: activity.run.unread ? "unread" : "read",
    }

  }

  return {
    ...state,
    ...(scheduledOnly ? {
      scheduledCursor: Math.max(cursor, update.cursor),
      scheduledInitialized: initialized || update.delivery === "baseline",
    } : {
      cursor: Math.max(cursor, update.cursor),
      initialized: state.initialized || update.delivery === "baseline",
      lastObservedCursor: Math.max(state.lastObservedCursor, update.cursor),
    }),
    sessions,
    scheduledRuns,
    deletedTaskSeqById,
    deletedSessionSeqById,
    lastDeletedTaskId: update.removedTaskId ?? state.lastDeletedTaskId,
    readSeqBySessionId,
  }
}
