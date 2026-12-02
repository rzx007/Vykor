import { registerBusinessDataFlusher } from "@renderer/lib/business-data"
import { create } from "zustand"
import type { DesktopActivityUpdate } from "@shared/activity-types"
import { projectScheduledActivity } from "@shared/scheduled-activity-view"
import { playNotificationSound } from "@renderer/lib/notification-sound"
import { normalizeNotificationSounds } from "@shared/settings-types"

import { applyActivityUpdate as reduceActivity, createActivityState, markSessionRead, type ActivityNotification } from "./activity-state"
import { readActivityPersistence, saveActivityPersistence } from "./activity-persistence"
import { clearPersistedActiveSessionId } from "./persistence"
import { saveComposerRecovery } from "./composer-recovery"
import { toast } from "@renderer/lib/toast"
import { sidebarQuery, type SidebarConnection } from "./sidebar-query"
import { observeSession, StaleSessionSnapshotError } from "./session-observation"
import { desktopSessionRecord, desktopSessionView } from "@shared/session-view"
import { isTopLevelSession, upsertSession } from "./helpers"
import { createAttachmentActions } from "./attachment-actions"
import {
  clearBrowserAnnotations,
  putBrowserAnnotation,
  removeBrowserAnnotation,
  updateBrowserAnnotationComment,
} from "./composer-draft-state"
import { createBootstrapActions } from "./bootstrap-actions"
import { createInitialState } from "./initial-state"
import { createProjectActions } from "./project-actions"
import { createProjectDetailsCoordinator } from "./project-details-coordinator"
import { createSelectedProjectGitRefreshScheduler } from "./project-git-scheduler"
import { createGoalRefreshScheduler } from "./goal-refresh-scheduler"
import { createPromptActions } from "./prompt-actions"
import { createQueuedPromptActions } from "./queued-prompt-actions"
import { createSessionActions } from "./session-actions"
import { selectActiveSessionRecord } from "./selectors"
import { createGoalActions } from "./goal-actions"
import { createApplySessionUpdate } from "./session-view-actions"
import type { DesktopSessionState } from "./types"

const selectedProjectGitRefreshScheduler = createSelectedProjectGitRefreshScheduler(
  (options) => useDesktopSessionStore.getState().refreshSelectedProjectGit(options),
  750
)
const goalRefreshScheduler = createGoalRefreshScheduler(
  (sessionId) => useDesktopSessionStore.getState().refreshGoal(sessionId),
  1_000
)
let desktopSessionEventSubscriptionCount = 0
let directObservation: ReturnType<typeof attachDirectSessionObservation> | undefined
let detachDesktopDaemonStatus: (() => void) | null = null
let detachScheduledActivity: (() => void) | null = null
let detachScopedActivity: (() => void) | null = null
let refreshSidebarTimer: ReturnType<typeof setTimeout> | undefined
let activitySidebarRevision = -1
const seenActivitySessions = new Set<string>()
const projectDetailsCoordinator = createProjectDetailsCoordinator()

export const useDesktopSessionStore = create<DesktopSessionState>((set, get) => {
  const context = {
    set,
    get,
    projectDetailsCoordinator,
    scheduleSelectedProjectGitRefresh: selectedProjectGitRefreshScheduler.schedule,
    readDirectSession: (refresh?: boolean) =>
      (directObservation ??= attachDirectSessionObservation()).synchronize(refresh),
  }

  return {
    ...createInitialState(),
    ...createBootstrapActions(context),
    ...createProjectActions(context),
    ...createSessionActions(context),
    ...createGoalActions(context),
    ...createPromptActions(context),
    ...createAttachmentActions(context),
    putBrowserAnnotation: (scope, record) => set((state) => putBrowserAnnotation(state, scope, record)),
    updateBrowserAnnotationComment: (scope, id, comment) => set((state) => updateBrowserAnnotationComment(state, scope, id, comment)),
    removeBrowserAnnotation: (scope, id) => set((state) => removeBrowserAnnotation(state, scope, id)),
    clearBrowserAnnotations: (scope) => set((state) => clearBrowserAnnotations(state, scope)),
    ...createQueuedPromptActions(context),
    applySessionUpdate: createApplySessionUpdate(context),
    applyActivityUpdate: (update: DesktopActivityUpdate) => {
      const previous = get().activity
      const removedSessions = new Set(update.removedSessionIds ?? [])
      const unavailableSessions = new Set([...removedSessions, ...(update.outsideScopeSessionIds ?? [])])
      const activeDeleted =
        get().activeSessionId !== null && unavailableSessions.has(get().activeSessionId!)
      const viewedSessionId =
        get().sessionView?.session.id === get().activeSessionId ? get().activeSessionId : null
      const {
        state: activity,
        notifications,
        sounds,
      } = reduceActivity(previous, update, viewedSessionId)
      if (activity === previous) return
      const scoped = update.source === "scoped-session"
      const scope = get().sidebarScope
      const acceptedSessions = update.sessions.flatMap((item) => {
        const session = activity.sessions[item.session.id]?.session
        return session && isTopLevelSession(session) ? [session] : []
      })
      if (activitySidebarRevision !== sidebarQuery.revision()) {
        activitySidebarRevision = sidebarQuery.revision()
        seenActivitySessions.clear()
      }
      const refreshesDirectory = update.delivery === "live" ||
        (update.delivery === "catchup" && update.eventType === "session.created") ||
        (scoped && update.delivery === "baseline" && previous.initialized)
      if (scope && get().loadStatus === "ready" && sidebarQuery.connection && refreshesDirectory) {
        const unseen = acceptedSessions.filter(session =>
          !scope.sessions.has(session.id) && !seenActivitySessions.has(session.id))
        if (unseen.length) {
          for (const session of unseen) seenActivitySessions.add(session.id)
          clearTimeout(refreshSidebarTimer)
          const connection = sidebarQuery.connection
          refreshSidebarTimer = setTimeout(() => {
            if (!connection.signal.aborted) void get().refreshSidebar().catch(() => undefined)
          }, 250)
        }
      }
      const sidebarSessions = scoped ? acceptedSessions.filter(session => scope?.sessions.has(session.id)) : acceptedSessions
      set((current) => ({
        activity,
        ...(unavailableSessions.size > 0 && current.sidebarScope ? {
          sidebarScope: {
            ...current.sidebarScope,
            sessions: new Set([...current.sidebarScope.sessions].filter(id => !unavailableSessions.has(id))),
          },
        } : {}),
        ...(removedSessions.size
          ? {
              composerDraftsByScope: Object.fromEntries(
                Object.entries(current.composerDraftsByScope).filter(
                  ([scope]) => !removedSessions.has(scope.replace(/^session:/, ""))
                )
              ),
              sessionRuntimes: Object.fromEntries(
                Object.entries(current.sessionRuntimes).filter(([id]) => !removedSessions.has(id))
              ),
            }
          : {}),
        sessions: sidebarSessions
          .reduce(
            (sessions, session) =>
              session.status === "archived"
                ? sessions.filter((row) => row.id !== session.id)
                : upsertSession(sessions, session),
            current.sessions
          )
          .filter((item) => !unavailableSessions.has(item.id)),
        archivedSessions: sidebarSessions
          .reduce(
            (sessions, session) =>
              session.status === "archived" ? upsertSession(sessions, session) : sessions.filter(row => row.id !== session.id),
            current.archivedSessions
          )
          .filter((item) => !unavailableSessions.has(item.id)),
        activeSessionId: activeDeleted ? null : current.activeSessionId,
        sessionView: activeDeleted ? null : current.sessionView,
        sessionReadAccess: activeDeleted ? undefined : current.sessionReadAccess,
      }))
      if (activeDeleted) clearPersistedActiveSessionId()
      saveActivityPersistence(activity)
      const settingsApi = typeof window === "undefined" ? undefined : window.desktop?.settings
      if ((sounds.length || notifications.length) && settingsApi?.snapshot) {
        const connection = scoped || update.source === "scheduled" ? sidebarQuery.connection : undefined
        void settingsApi
          .snapshot()
          .then((settings) => {
            if (connection?.signal.aborted) return
            const stillVisible = (item: ActivityNotification) =>
              !scoped || !item.sessionId || !!get().activity.sessions[item.sessionId]
            const selectedSounds = normalizeNotificationSounds(settings.notificationSounds)
            for (const { status } of sounds.filter(stillVisible)) {
              if (status === "completed" || status === "needs_input" || status === "failed")
                void playNotificationSound(selectedSounds[status])
            }
            if (settings.notificationMode === "never") return
            return Promise.all(
              notifications.filter(stillVisible).map((notification) => {
                return window.desktop.tray.notify({
                  title: notification.title,
                  body: notification.body,
                  source: scoped ? "scoped-session" : "scheduled",
                  ...((scoped ? activity.libraryID : update.libraryID) ? { libraryID: scoped ? activity.libraryID : update.libraryID } : {}),
                  silent: true,
                  ...(notification.status === "completed" || notification.status === "failed" || notification.status === "needs_input" ? { eventStatus: notification.status, eventId: notification.eventId } : {}),
                  ...(notification.sessionId ? { sessionId: notification.sessionId } : {}),
                  ...(notification.permissionId ? { permissionId: notification.permissionId } : {}),
                  ...(notification.attentionId ? { attentionId: notification.attentionId } : {}),
                  ...(settings.notificationMode === "always" ? { showWhenFocused: true } : {}),
                })
              })
            )
          })
          .catch(() => undefined)
      }
    },
    markActivitySessionRead: (sessionId) => {
      const activity = markSessionRead(get().activity, sessionId)
      set({ activity })
      saveActivityPersistence(activity)
    },
  }
})

// Background saves cover edits and reconciliation; the sender explicitly saves identity before IPC.
let recoveryTimer: ReturnType<typeof setTimeout> | undefined
let warnedRecoveryStorage = false
async function flushComposerRecovery(): Promise<void> {
  clearTimeout(recoveryTimer)
  recoveryTimer = undefined
  const state = useDesktopSessionStore.getState()
  if (!state.composerRecoveryReady) {
    if (Object.keys(state.composerDraftsByScope).length) throw new Error("草稿仍在加载，请稍后重试。")
    return
  }
  const saved = await saveComposerRecovery(state)
  if (!saved && !warnedRecoveryStorage) {
    warnedRecoveryStorage = true
    toast.error("草稿暂时无法保存到本机，请在关闭窗口前复制重要内容。")
  }
  if (!saved) throw new Error("草稿未保存，已停止关闭窗口。")
  const latest = useDesktopSessionStore.getState()
  if (latest.composerDraftsByScope !== state.composerDraftsByScope || latest.sessionRuntimes !== state.sessionRuntimes)
    await flushComposerRecovery()
}
registerBusinessDataFlusher(flushComposerRecovery)
useDesktopSessionStore.subscribe((state, previous) => {
  if (state.composerRecoveryReady && (state.composerDraftsByScope !== previous.composerDraftsByScope || state.sessionRuntimes !== previous.sessionRuntimes)) {
    clearTimeout(recoveryTimer)
    recoveryTimer = setTimeout(() => void flushComposerRecovery().catch(() => undefined), 250)
  }
})

function attachDirectSessionObservation() {
  let active: {
    sessionId: string
    connection?: SidebarConnection
    controller: AbortController
    ready: Promise<void>
  } | undefined
  let libraryId: string | undefined
  const { getState, setState } = useDesktopSessionStore
  function synchronize(refresh = false): Promise<void> {
    const state = getState()
    const sessionId = state.activeSessionId
    const selected = selectActiveSessionRecord(state) ?? undefined
    const connection = sidebarQuery.connection
    if (!sessionId) {
      active?.controller.abort()
      active = undefined
      return Promise.resolve()
    }
    if (!refresh && active?.sessionId === sessionId && active.connection === connection) return active.ready
    const previous = active
    previous?.controller.abort()
    const controller = new AbortController()
    let settle!: () => void
    let fail!: (error: unknown) => void
    const ready = new Promise<void>((resolve, reject) => { settle = resolve; fail = reject })
    void ready.catch(() => undefined)
    active = { sessionId, connection, controller, ready }
    controller.signal.addEventListener("abort", () => fail(controller.signal.reason), { once: true })
    if (!connection) {
      void window.desktop?.sessions?.unbindHostSession?.().catch(() => undefined)
      setState({ sessionView: null, sessionReadAccess: undefined, sessionReadError: sidebarQuery.reason })
      fail(new Error(sidebarQuery.reason))
      return ready
    }
    const replacedConnection = previous?.connection !== connection
    if (replacedConnection) setState({ sessionView: null, sessionReadAccess: undefined, sessionReadError: undefined })
    const originalLibrary = replacedConnection && previous?.sessionId === sessionId ? libraryId : undefined
    const onView: Parameters<typeof observeSession>[2] = (view, access) => {
      const latest = getState()
      if (latest.activeSessionId !== sessionId || controller.signal.aborted) return
      libraryId = view.libraryID
      const current = latest.sessionView
      if (view.event?.type === "session.message.part.delta" && current?.session.id === sessionId) {
        setState({ sessionView: { ...current, cursor: view.cursor, parts: view.parts as typeof current.parts } })
      } else {
        const workflowChanged = view.status === "connected" && (!view.event || (
          view.event.sessionId === sessionId && view.event.type.startsWith("workflow.")
        ))
        latest.applySessionUpdate({
          ...desktopSessionView(view, desktopSessionRecord(view.session, selected?.workspaceMode === "outside_project")),
          workflowRevision: workflowChanged ? view.cursor : current?.workflowRevision,
        })
        goalRefreshScheduler.schedule(sessionId)
        if (access !== latest.sessionReadAccess || latest.sessionReadError)
          setState({ sessionReadAccess: access, sessionReadError: undefined })
      }
      settle()
    }
    const onError = (error: unknown) => {
      if (!controller.signal.aborted && getState().activeSessionId === sessionId) {
        void window.desktop?.sessions?.unbindHostSession?.().catch(() => undefined)
        const current = getState().sessionView
        setState({
          sessionView: error instanceof StaleSessionSnapshotError && current?.session.id === sessionId
            ? { ...current, syncStatus: "reconnecting" } : null,
          sessionReadAccess: undefined,
          sessionReadError: error instanceof Error ? error.message : String(error),
        })
      }
      fail(error)
    }
    const beginObservation = async () => {
      if (originalLibrary) {
        const currentLibrary = await connection.library({ signal: controller.signal })
        if (controller.signal.aborted || getState().activeSessionId !== sessionId) return
        if (currentLibrary !== originalLibrary) {
          libraryId = currentLibrary
          void window.desktop?.sessions?.unbindHostSession?.().catch(() => undefined)
          clearPersistedActiveSessionId()
          setState({ activeSessionId: null, sessionView: null, sessionReadAccess: undefined, sessionReadError: undefined })
          return
        }
      }
      void window.desktop?.sessions?.bindHostSession?.(sessionId).catch(() => undefined)
      await observeSession(connection, sessionId, onView, onError, controller.signal)
    }
    void beginObservation().catch(onError).finally(() => {
      fail(connection.signal.reason ?? new Error("会话订阅已结束。"))
    })
    return ready
  }
  const detachStore = useDesktopSessionStore.subscribe((state, previous) => {
    if (state.activeSessionId !== previous.activeSessionId && active?.sessionId !== state.activeSessionId) {
      active?.controller.abort()
      active = undefined
      if (state.sessionReadAccess) setState({ sessionReadAccess: undefined })
    }
  })
  const detachSidebar = sidebarQuery.subscribe(() => {
    if (active) void synchronize()
  })
  return {
    synchronize,
    dispose() {
      active?.controller.abort()
      detachStore()
      detachSidebar()
    },
  }
}

export function attachScopedSessionActivity(options: {
  refreshDirectory?(connection: SidebarConnection): void
  sessionUnavailable?(ids: ReadonlySet<string>): void
} = {}): () => void {
  let controller: AbortController | undefined
  const reset = (libraryID?: string) => {
    useDesktopSessionStore.setState(({ activity }) => ({
      activity: {
        ...createActivityState(libraryID ? readActivityPersistence(libraryID) : undefined),
        libraryID,
        scheduledRuns: activity.scheduledRuns,
        scheduledLibraryID: activity.scheduledLibraryID,
        scheduledCursor: activity.scheduledCursor,
        scheduledInitialized: activity.scheduledInitialized,
        lastScheduledNotifiedCursor: activity.lastScheduledNotifiedCursor,
        deletedTaskSeqById: activity.deletedTaskSeqById,
        lastDeletedTaskId: activity.lastDeletedTaskId,
      },
    }))
  }
  const synchronize = () => {
    controller?.abort()
    const connection = sidebarQuery.connection
    if (useDesktopSessionStore.getState().activity.libraryID) reset()
    if (!connection) return
    const current = new AbortController()
    controller = current
    void (async () => {
      for await (const update of connection.observeActivity({ signal: current.signal })) {
        if (current.signal.aborted || connection.signal.aborted) return
        const { libraryID, sessions, outsideScopeSessionIds, ...change } = update
        if (useDesktopSessionStore.getState().activity.libraryID !== libraryID) reset(libraryID)
        const state = useDesktopSessionStore.getState()
        const ids = new Set(sessions.map(item => item.session.id))
        const missedSessionIds = change.delivery === "baseline"
          ? Object.keys(state.activity.sessions).filter(id => !ids.has(id))
          : []
        const unavailable = [...missedSessionIds, ...(outsideScopeSessionIds ?? [])]
        const refreshDirectory = state.activity.initialized &&
          sessions.some(item => !Object.hasOwn(state.activity.sessions, item.session.id))
        state.applyActivityUpdate({
          ...change,
          source: "scoped-session",
          outsideScopeSessionIds: unavailable,
          scheduled: [],
          sessions: sessions.map(item => {
            const prior = state.sessions.find(row => row.id === item.session.id) ??
              state.archivedSessions.find(row => row.id === item.session.id)
            return {
              ...item,
              attentionState: "read",
              session: desktopSessionRecord(item.session, prior?.workspaceMode === "outside_project"),
            }
          }),
        })
        const removed = new Set([...unavailable, ...(change.removedSessionIds ?? [])])
        if (removed.size) options.sessionUnavailable?.(removed)
        if (refreshDirectory) options.refreshDirectory?.(connection)
      }
    })().catch(() => undefined)
  }
  const unsubscribe = sidebarQuery.subscribe(synchronize)
  synchronize()
  return () => {
    controller?.abort()
    unsubscribe()
  }
}

function attachScheduledActivity(): () => void {
  let controller: AbortController | undefined
  const synchronize = () => {
    controller?.abort()
    const connection = sidebarQuery.connection
    const schedule = connection?.platform?.schedule
    useDesktopSessionStore.setState(({ activity }) => ({
      activity: { ...activity, scheduledRuns: {}, scheduledInitialized: false },
    }))
    if (!connection || !schedule) return
    controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, connection.signal])
    void (async () => {
      for await (const { runs, ...change } of schedule.activity({ signal })) {
        if (signal.aborted || sidebarQuery.connection !== connection) return
        const state = useDesktopSessionStore.getState()
        if (change.libraryID !== state.activity.scheduledLibraryID) {
          useDesktopSessionStore.setState(({ activity }) => ({
            activity: {
              ...activity, scheduledLibraryID: change.libraryID, scheduledCursor: 0, scheduledInitialized: false,
              lastScheduledNotifiedCursor: 0, deletedTaskSeqById: {}, lastDeletedTaskId: undefined,
            },
          }))
        }
        state.applyActivityUpdate({
          ...change, source: "scheduled", sessions: [],
          scheduled: runs.map(run => projectScheduledActivity(run, change.cursor)),
        })
      }
    })().catch(() => undefined)
  }
  const unsubscribe = sidebarQuery.subscribe(synchronize)
  synchronize()
  return () => {
    controller?.abort()
    unsubscribe()
  }
}

export function attachDesktopSessionEvents(): () => void {
  if (desktopSessionEventSubscriptionCount === 0) {
    detachDesktopDaemonStatus = useDesktopSessionStore.getState().attachDaemonEvents()
    detachScopedActivity = attachScopedSessionActivity()
    if (!directObservation) {
      directObservation = attachDirectSessionObservation()
      void directObservation.synchronize()
    }
    detachScheduledActivity = attachScheduledActivity()

  }
  desktopSessionEventSubscriptionCount += 1

  let cleanedUp = false
  return () => {
    if (cleanedUp) return
    cleanedUp = true
    desktopSessionEventSubscriptionCount -= 1
    if (desktopSessionEventSubscriptionCount > 0) return

    directObservation?.dispose()
    directObservation = undefined
    detachDesktopDaemonStatus?.()
    detachScheduledActivity?.()
    detachScopedActivity?.()
    detachDesktopDaemonStatus = null
    detachScheduledActivity = null
    detachScopedActivity = null
    selectedProjectGitRefreshScheduler.reset()
    goalRefreshScheduler.reset()
  }
}
