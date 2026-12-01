import { registerBusinessDataFlusher } from "@renderer/lib/business-data"
import { create } from "zustand"
import type { DesktopActivityUpdate } from "@shared/activity-types"
import { playNotificationSound } from "@renderer/lib/notification-sound"
import { normalizeNotificationSounds } from "@shared/settings-types"

import { applyActivityUpdate as reduceActivity, markSessionRead } from "./activity-state"
import { saveActivityPersistence } from "./activity-persistence"
import { clearPersistedActiveSessionId } from "./persistence"
import { saveComposerRecovery } from "./composer-recovery"
import { toast } from "@renderer/lib/toast"
import { sidebarQuery, type SidebarConnection } from "./sidebar-query"
import { observeSession, usesDirectSessionRead } from "./session-observation"
import { desktopSessionRecord, desktopSessionView } from "@shared/session-view"
import { isTopLevelSession, upsertSession } from "./helpers"
import { createAttachmentActions } from "./attachment-actions"
import {
  clearBrowserAnnotations,
  putBrowserAnnotation,
  removeBrowserAnnotation,
  updateBrowserAnnotationComment,
} from "./composer-draft-state"
import { attachDesktopDaemonStatusEvents, createBootstrapActions } from "./bootstrap-actions"
import { createInitialState } from "./initial-state"
import { createProjectActions } from "./project-actions"
import { createProjectDetailsCoordinator } from "./project-details-coordinator"
import { createSelectedProjectGitRefreshScheduler } from "./project-git-scheduler"
import { createGoalRefreshScheduler } from "./goal-refresh-scheduler"
import { createPromptActions } from "./prompt-actions"
import { createQueuedPromptActions } from "./queued-prompt-actions"
import { createSessionActions } from "./session-actions"
import { createGoalActions } from "./goal-actions"
import { createApplySessionUpdate } from "./session-view-actions"
import { applySessionPartDeltas } from "./session-view-state"
import { createSessionUpdateDeliveryAcknowledger } from "./session-update-delivery"
import type { DesktopSessionState } from "./types"
import { sessionAccessReauthorizeMessage, type DesktopSessionUpdate } from "@shared/session-types"

const selectedProjectGitRefreshScheduler = createSelectedProjectGitRefreshScheduler(
  (options) => useDesktopSessionStore.getState().refreshSelectedProjectGit(options),
  750
)
const goalRefreshScheduler = createGoalRefreshScheduler(
  (sessionId) => useDesktopSessionStore.getState().refreshGoal(sessionId),
  1_000
)
let desktopSessionEventSubscriptionCount = 0
let detachDesktopSessionUpdates: (() => void) | null = null
let readDirectSession: ((refresh?: boolean) => Promise<void>) | undefined
let detachDesktopDaemonStatus: (() => void) | null = null
let detachDesktopAttachmentUploads: (() => void) | null = null
let detachDesktopActivity: (() => void) | null = null
let refreshSidebarTimer: ReturnType<typeof setTimeout> | undefined
let activitySidebarRevision = -1
const seenActivitySessions = new Set<string>()
let activityAttachGeneration = 0
const projectDetailsCoordinator = createProjectDetailsCoordinator()

export const useDesktopSessionStore = create<DesktopSessionState>((set, get) => {
  const context = {
    set,
    get,
    projectDetailsCoordinator,
    scheduleSelectedProjectGitRefresh: selectedProjectGitRefreshScheduler.schedule,
    readDirectSession: async (refresh?: boolean) => { await readDirectSession?.(refresh) },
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
      const activeDeleted =
        get().activeSessionId !== null && removedSessions.has(get().activeSessionId!)
      const viewedSessionId =
        get().sessionView?.session.id === get().activeSessionId ? get().activeSessionId : null
      const {
        state: activity,
        notifications,
        sounds,
      } = reduceActivity(previous, update, viewedSessionId)
      if (activity === previous) return
      const acceptedSessions = update.sessions.flatMap((item) => {
        const session = activity.sessions[item.session.id]?.session
        return session && isTopLevelSession(session) ? [session] : []
      })
      if (activitySidebarRevision !== sidebarQuery.revision()) {
        activitySidebarRevision = sidebarQuery.revision()
        seenActivitySessions.clear()
      }
      const scope = get().sidebarScope
      const refreshesDirectory = update.delivery === "live" ||
        (update.delivery === "catchup" && update.eventType === "session.created")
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
      set((current) => ({
        activity,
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
        sessions: acceptedSessions
          .reduce(
            (sessions, session) =>
              session.status === "archived"
                ? sessions.filter((row) => row.id !== session.id)
                : upsertSession(sessions, session),
            current.sessions
          )
          .filter((item) => !removedSessions.has(item.id)),
        archivedSessions: acceptedSessions
          .reduce(
            (sessions, session) =>
              session.status === "archived" ? upsertSession(sessions, session) : sessions,
            current.archivedSessions
          )
          .filter((item) => !removedSessions.has(item.id)),
        activeSessionId: activeDeleted ? null : current.activeSessionId,
        sessionView: activeDeleted ? null : current.sessionView,
      }))
      if (activeDeleted) clearPersistedActiveSessionId()
      saveActivityPersistence(activity)
      if (sounds.length || notifications.length) {
        void window.desktop.settings
          .snapshot()
          .then((settings) => {
            const selectedSounds = normalizeNotificationSounds(settings.notificationSounds)
            for (const { status } of sounds) {
              if (status === "completed" || status === "needs_input" || status === "failed")
                void playNotificationSound(selectedSounds[status])
            }
            if (settings.notificationMode === "never") return
            return Promise.all(
              notifications.map((notification) => {
                return window.desktop.tray.notify({
                  title: notification.title,
                  body: notification.body,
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

function attachDirectSessionObservation(): () => void {
  if (typeof window.desktop.sessions.readAccess !== "function") return () => {}
  let active: {
    sessionId: string
    connection?: SidebarConnection
    controller?: AbortController
    ready: Promise<void>
  } | undefined
  let libraryId: string | undefined
  const { getState, setState } = useDesktopSessionStore
  function synchronize(refresh = false): Promise<void> {
    const state = getState()
    const sessionId = state.activeSessionId
    const selected = state.sessionView?.session.id === sessionId ? state.sessionView.session :
      state.sessions.find(session => session.id === sessionId) ?? state.archivedSessions.find(session => session.id === sessionId)
    const connection = sidebarQuery.connection
    if (!sessionId || !usesDirectSessionRead(selected)) {
      active?.controller?.abort()
      active = undefined
      return Promise.resolve()
    }
    if (!refresh && active?.sessionId === sessionId && active.connection === connection) return active.ready
    const previous = active
    previous?.controller?.abort()
    const controller = new AbortController()
    let settle!: () => void
    let fail!: (error: unknown) => void
    const ready = new Promise<void>((resolve, reject) => { settle = resolve; fail = reject })
    void ready.catch(() => undefined)
    active = { sessionId, connection, controller, ready }
    controller.signal.addEventListener("abort", () => fail(controller.signal.reason), { once: true })
    if (!connection) {
      setState({ sessionView: null, sessionReadError: sidebarQuery.reason })
      fail(new Error(sidebarQuery.reason))
      return ready
    }
    const replacedConnection = previous?.connection !== connection
    if (replacedConnection) setState({ sessionView: null, sessionReadError: undefined })
    let rebind = replacedConnection && previous?.sessionId === sessionId
    let checkingAccess = false
    void observeSession(connection, sessionId, view => {
      const latest = getState()
      if (latest.activeSessionId !== sessionId || controller.signal.aborted) return
      if (libraryId && libraryId !== view.libraryID && previous?.sessionId === sessionId) {
        libraryId = view.libraryID
        clearPersistedActiveSessionId()
        setState({ activeSessionId: null, sessionView: null, sessionReadError: undefined })
        void window.desktop.sessions.close().catch(() => undefined)
        sidebarQuery.disconnect("会话库已变化，请重新授权并选择会话。")
        return
      }
      libraryId = view.libraryID
      // After an external restart CORS can hide the HTTP 401. Main can verify
      // the registered instance without broadening the renderer's origin access.
      if (view.status === "reconnecting" && !checkingAccess) {
        checkingAccess = true
        void window.desktop.sessions.readAccess(false).catch(error => {
          if (!controller.signal.aborted && sidebarQuery.connection === connection &&
            error instanceof Error && error.message.includes(sessionAccessReauthorizeMessage)) {
            sidebarQuery.disconnect(sessionAccessReauthorizeMessage)
          }
        }).finally(() => { checkingAccess = false })
      }
      if (rebind) {
        rebind = false
        void window.desktop.sessions.open(sessionId).catch(() => undefined)
      }
      const current = latest.sessionView
      if (view.event?.type === "session.message.part.delta" && current?.session.id === sessionId) {
        setState({ sessionView: { ...current, cursor: view.cursor, parts: view.parts as typeof current.parts } })
      } else {
        latest.applySessionUpdate(desktopSessionView(view, desktopSessionRecord(view.session, selected?.workspaceMode === "outside_project")))
        goalRefreshScheduler.schedule(sessionId)
        if (latest.sessionReadError) setState({ sessionReadError: undefined })
      }
      settle()
    }, error => {
      if (getState().activeSessionId === sessionId) {
        setState({ sessionView: null, sessionReadError: error instanceof Error ? error.message : String(error) })
      }
      fail(error)
    }, controller.signal).finally(() => {
      fail(connection.signal.reason ?? new Error("会话订阅已结束。"))
    })
    return ready
  }
  readDirectSession = synchronize
  const detachStore = useDesktopSessionStore.subscribe((state, previous) => {
    if (state.activeSessionId !== previous.activeSessionId) void synchronize()
  })
  const detachSidebar = sidebarQuery.subscribe(() => { void synchronize() })
  void synchronize()
  return () => {
    active?.controller?.abort()
    readDirectSession = undefined
    detachStore()
    detachSidebar()
  }
}

export function attachDesktopSessionEvents(): () => void {
  if (desktopSessionEventSubscriptionCount === 0) {
    detachDesktopDaemonStatus = attachDesktopDaemonStatusEvents({
      set: useDesktopSessionStore.setState,
      get: useDesktopSessionStore.getState,
      projectDetailsCoordinator,
    })
    const acknowledger = createSessionUpdateDeliveryAcknowledger(window.desktop.sessions)
    const detachDirect = attachDirectSessionObservation()
    let activeSubscriptionId: string | null = null
    let activeGeneration = 0
    const unsubscribe = window.desktop.sessions.onUpdated((update: DesktopSessionUpdate) => {
      const state = useDesktopSessionStore.getState()
      const known = update.kind === "snapshot" ? update.view.session :
        state.sessions.find(session => session.id === update.sessionId) ?? state.sessionView?.session
      if (usesDirectSessionRead(known)) {
        if (update.kind === "snapshot" && update.view.session.id === state.activeSessionId) {
          const revision = update.view.workflowRevision ?? 0
          if (state.nativeWorkflowRevision?.sessionId !== state.activeSessionId || state.nativeWorkflowRevision.revision !== revision) {
            useDesktopSessionStore.setState({ nativeWorkflowRevision: { sessionId: update.view.session.id, revision } })
          }
        }
        acknowledger.acknowledge(update, "applied")
        return
      }
      if (
        activeSubscriptionId !== null &&
        update.subscriptionId !== activeSubscriptionId &&
        update.generation < activeGeneration
      ) return
      if (
        activeSubscriptionId === update.subscriptionId &&
        update.generation < activeGeneration
      ) return
      if (
        activeSubscriptionId === update.subscriptionId &&
        update.generation > activeGeneration &&
        update.kind !== "snapshot"
      ) {
        acknowledger.acknowledge(update, "resync-required")
        return
      }

      if (update.kind === "snapshot") {
        activeSubscriptionId = update.subscriptionId
        activeGeneration = update.generation
        useDesktopSessionStore.getState().applySessionUpdate(update.view)
        goalRefreshScheduler.schedule(update.view.session.id)
        acknowledger.acknowledge(update, "applied")
        return
      }

      if (
        state.activeSessionId !== update.sessionId ||
        state.sessionView?.session.id !== update.sessionId
      ) {
        acknowledger.acknowledge(update, "resync-required")
        return
      }
      const result = applySessionPartDeltas(state.sessionView, update)
      if (result.kind === "resync-required") {
        acknowledger.acknowledge(update, "resync-required")
        return
      }
      activeSubscriptionId = update.subscriptionId
      activeGeneration = update.generation
      useDesktopSessionStore.setState({ sessionView: result.view })
      acknowledger.acknowledge(update, "applied")
    })
    detachDesktopSessionUpdates = () => {
      unsubscribe()
      acknowledger.dispose()
      detachDirect()
    }
    if (typeof window.desktop.activity?.onUpdated === "function") {
      const generation = ++activityAttachGeneration
      detachDesktopActivity = window.desktop.activity.onUpdated((update) => {
        useDesktopSessionStore.getState().applyActivityUpdate(update)
      })
      void window.desktop.activity
        .open()
        .then((baseline) => {
          if (generation === activityAttachGeneration) {
            useDesktopSessionStore.getState().applyActivityUpdate(baseline)
          }
        })
        .catch(() => undefined)
    }
    if (typeof window.desktop.attachments?.onUploadEvent === "function") {
      detachDesktopAttachmentUploads = window.desktop.attachments.onUploadEvent((event) => {
        useDesktopSessionStore.getState().applyAttachmentUploadEvent(event)
      })
    }
    const activeSessionId = useDesktopSessionStore.getState().activeSessionId
    if (activeSessionId && typeof window.desktop.sessions.open === "function") {
      void useDesktopSessionStore.getState().resyncActiveSessionSnapshot()
    }
  }
  desktopSessionEventSubscriptionCount += 1

  let cleanedUp = false
  return () => {
    if (cleanedUp) return
    cleanedUp = true
    desktopSessionEventSubscriptionCount -= 1
    if (desktopSessionEventSubscriptionCount > 0) return

    detachDesktopSessionUpdates?.()
    detachDesktopDaemonStatus?.()
    detachDesktopAttachmentUploads?.()
    detachDesktopActivity?.()
    activityAttachGeneration += 1
    detachDesktopSessionUpdates = null
    detachDesktopDaemonStatus = null
    detachDesktopAttachmentUploads = null
    detachDesktopActivity = null
    selectedProjectGitRefreshScheduler.reset()
    goalRefreshScheduler.reset()
  }
}
