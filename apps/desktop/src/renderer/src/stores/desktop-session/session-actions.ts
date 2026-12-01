import { toast } from "@renderer/lib/toast"
import { reconcileSubmittedDrafts } from "./composer-draft-state"
import type { UpdateDesktopSessionPermissionModeInput } from "@shared/session-types"
import { forgetSessionActivity } from "./activity-state"
import { saveActivityPersistence } from "./activity-persistence"
import { errorMessage } from "./error-state"
import { forgetSessionGoals } from "./goal-actions"
import {
  isSessionPinned,
  resolveSessionWorkspace,
  sessionEffort,
  sessionPermissionMode,
  sessionWorkMode,
  sessionProvider,
  upsertProject,
  upsertSession,
} from "./helpers"
import {
  beginOperation,
  createEmptySessionRuntime,
  failOperation,
  removeOperation,
} from "./operation-state"
import { clearPersistedActiveSessionId, writePersistedActiveSessionId } from "./persistence"
import { createStartSessionAction } from "./start-session-action"
import {
  acceptActiveSessionView,
  reconcileRuntimeWithView,
  releaseAcknowledgedRuntime,
} from "./session-view-state"
import { parseDesktopContextUsageSnapshot } from "@shared/parse-context-usage-snapshot"
import { usesDirectSessionRead } from "./session-observation"
import { selectActiveSessionRecord } from "./selectors"
import type {
  DesktopSessionRuntime,
  DesktopSessionState,
  DesktopStoreContext,
  SessionActions,
} from "./types"

interface SessionActionsContext extends DesktopStoreContext {
  scheduleSelectedProjectGitRefresh: (force: boolean) => void
  readDirectSession?: (refresh?: boolean) => Promise<void>
}

type OpenSessionResult = "applied" | "cancelled" | "failed"

export function createSessionActions(context: SessionActionsContext): SessionActions {
  const { get, set, projectDetailsCoordinator } = context
  let primaryNavigationGeneration = 0
  let defaultSettingsGeneration = 0
  let contextUsageGeneration = 0
  let latestContextUsageRequest: Promise<boolean | void> | undefined
  const runtimeConfigGeneration = new Map<string, number>()
  const pluginSelectionGeneration = new Map<string, number>()
  const nextRuntimeConfigGeneration = (sessionId: string): number => {
    const generation = (runtimeConfigGeneration.get(sessionId) ?? 0) + 1
    runtimeConfigGeneration.set(sessionId, generation)
    return generation
  }
  let defaultSettingsWrite: Promise<void> = Promise.resolve()
  const advancePrimaryNavigation = (): number => {
    primaryNavigationGeneration += 1
    return primaryNavigationGeneration
  }
  const openPrimarySession = async (sessionId: string): Promise<OpenSessionResult> => {
    const navigationGeneration = primaryNavigationGeneration
    const projectSelectionGeneration = projectDetailsCoordinator.beginSelection()
    const state = get()
    const known = state.sessionView?.session.id === sessionId ? state.sessionView.session :
      state.sessions.find(session => session.id === sessionId) ??
      state.archivedSessions.find(session => session.id === sessionId)
    const direct = usesDirectSessionRead(known)
    const operationId = globalThis.crypto.randomUUID()
    set((state) => {
      const previousActiveSessionId = state.activeSessionId
      const runtime = state.sessionRuntimes[sessionId] ?? createEmptySessionRuntime()
      const openingRuntime = beginOperation(abandonOpenSessionOperations(runtime), {
        id: operationId,
        kind: "open-session",
        sessionId,
        startedAt: Date.now(),
      })
      return {
        activeSessionId: sessionId,
        sessionView: null,
        sessionReadAccess: undefined,
        sessionReadError: undefined,
        contextUsageSnapshot: null,
        sessionRuntimes: {
          ...state.sessionRuntimes,
          ...(previousActiveSessionId && previousActiveSessionId !== sessionId
            ? {
                [previousActiveSessionId]: releaseAcknowledgedRuntime(
                  state.sessionRuntimes[previousActiveSessionId] ?? createEmptySessionRuntime()
                ),
              }
            : {}),
          [sessionId]: openingRuntime,
        },
      }
    })
    try {
      let view
      if (direct) {
        await context.readDirectSession?.(true)
        view = get().sessionView
        if (view?.session.id !== sessionId || navigationGeneration !== primaryNavigationGeneration)
          return "cancelled"
        const session = view.session
        if (projectDetailsCoordinator.ownsSelection(projectSelectionGeneration))
          set(state => resolveSessionWorkspace(state.projects, session))
      } else {
        view = await window.desktop.sessions.openTemporary(sessionId)
        const snapshot = view
        if (snapshot.session.id !== sessionId) return "cancelled"
        let opened = false
        set((state) => {
          const runtime = state.sessionRuntimes[sessionId]
          const current = state.activeSessionId === sessionId && navigationGeneration === primaryNavigationGeneration
          if (runtime?.operations[operationId]?.phase !== "pending") {
            // A session update can settle the open operation before its reply arrives.
            opened = current && state.sessionView?.session.id === sessionId
            return state
          }
          const settled = removeOperation(runtime, operationId)
          if (!current) return { sessionRuntimes: { ...state.sessionRuntimes, [sessionId]: settled } }

          const accepted = acceptActiveSessionView(state.activeSessionId, state.sessionView, snapshot)
          const sessionRuntimes = {
            ...state.sessionRuntimes,
            [sessionId]: reconcileRuntimeWithView(settled, snapshot),
          }
          opened = accepted?.session.id === sessionId
          if (accepted !== snapshot) return { sessionRuntimes }

          const session = snapshot.session
          return {
            ...(projectDetailsCoordinator.ownsSelection(projectSelectionGeneration)
              ? resolveSessionWorkspace(state.projects, session) : {}),
            ...reconcileSubmittedDrafts(state, snapshot),
            sessionView: snapshot,
            selectedModel: session.model,
            selectedProvider: sessionProvider(session, state.defaultProvider),
            selectedPermissionMode: sessionPermissionMode(session, state.defaultPermissionMode),
            selectedWorkMode: sessionWorkMode(session),
            selectedEffort: sessionEffort(session),
            sessions:
              session.status === "archived"
                ? state.sessions.filter((item) => item.id !== session.id)
                : upsertSession(state.sessions, session),
            archivedSessions:
              session.status === "archived"
                ? upsertSession(state.archivedSessions, session)
                : state.archivedSessions,
            sessionRuntimes,
          }
        })
        if (!opened) return "cancelled"
      }

      get().markActivitySessionRead(sessionId)
      if (!direct && view.session.storage !== "memory") writePersistedActiveSessionId(sessionId)
      const workspace = resolveSessionWorkspace(get().projects, view.session)
      if (
        workspace.selectedProject &&
        projectDetailsCoordinator.ownsSelection(projectSelectionGeneration)
      ) {
        const projectId = workspace.selectedProject.id
        const projectDetailsGeneration = projectDetailsCoordinator.beginDetails(projectId)
        const path = workspace.selectedProject.path
        const isCurrent = () =>
          primaryNavigationGeneration === navigationGeneration &&
          get().activeSessionId === sessionId && get().selectedProject?.id === projectId &&
          projectDetailsCoordinator.ownsDetails(projectId, projectDetailsGeneration)
        const inspectProject = async () => {
          try {
            const details = await window.desktop.sessions.inspectProject(path)
            if (!isCurrent()) return "cancelled"
            set((state) => ({
              projects: upsertProject(state.projects, details.project),
              selectedProject: details.project,
              selectedProjectGit: details.git ?? Boolean(details.branch || details.branches?.length),
              selectedProjectGitCheckedAt: Date.now(),
              branch: details.branch,
              branches: details.branches ?? [],
            }))
          } catch {
            if (!isCurrent()) return
            set({
              selectedProjectGit: false,
              selectedProjectGitCheckedAt: Date.now(),
              branch: null,
              branches: [],
            })
          }
          return undefined
        }
        if (direct) void inspectProject()
        else if (await inspectProject() === "cancelled") return "cancelled"
      }
      return "applied"
    } catch (error) {
      let failed = false
      set((state) => {
        const runtime = state.sessionRuntimes[sessionId]
        const operation = runtime?.operations[operationId]
        if (!operation || operation.phase !== "pending") {
          return state
        }
        if (state.activeSessionId !== sessionId || navigationGeneration !== primaryNavigationGeneration) {
          return {
            sessionRuntimes: {
              ...state.sessionRuntimes,
              [sessionId]: removeOperation(runtime, operationId),
            },
          }
        }
        failed = true
        clearPersistedActiveSessionId()
        const failedRuntime = failOperation(runtime, operationId, errorMessage(error), Date.now())
        return {
          sessionRuntimes: {
            ...state.sessionRuntimes,
            [sessionId]: failedRuntime,
          },
        }
      })
      return failed ? "failed" : "cancelled"
    }
  }

  const updateModes = async (
    input: UpdateDesktopSessionPermissionModeInput,
    isCurrent?: () => boolean
  ): Promise<void> => {
    const sessionId = input.sessionId
    if (get().pendingModeChanges[sessionId]) throw new Error("模式正在保存，请稍后再试。")
    set((state) => ({ pendingModeChanges: { ...state.pendingModeChanges, [sessionId]: true } }))
    try {
      const session = await window.desktop.sessions.updatePermissionMode(input)
      if (isCurrent && !isCurrent()) return
      set((state) => ({
        sessions: upsertSession(state.sessions, session),
        ...(state.activeSessionId === sessionId ? {
          selectedPermissionMode: sessionPermissionMode(session, state.selectedPermissionMode),
          selectedWorkMode: sessionWorkMode(session),
        } : {}),
        sessionView: state.sessionView?.session.id === sessionId ? { ...state.sessionView, session } : state.sessionView,
      }))
    } catch (error) {
      toast.error("模式未能保存", errorMessage(error))
      throw error
    } finally {
      set((state) => ({ pendingModeChanges: { ...state.pendingModeChanges, [sessionId]: false } }))
    }
  }

  return {
    async startNewConversation() {
      advancePrimaryNavigation()
      void window.desktop.sessions.unbindHostSession?.().catch(() => undefined)
      clearPersistedActiveSessionId()
      const newConversationRuntime = createEmptySessionRuntime()
      set((state) => {
        const previous = state.sessions.find((session) => session.id === state.activeSessionId)
        return {
          activeSessionId: null,
          sessionView: null,
          contextUsageSnapshot: null,
          selectedModel: previous?.model ?? state.selectedModel ?? state.defaultModel,
          selectedProvider: previous
            ? sessionProvider(previous, state.selectedProvider)
            : (state.selectedProvider ?? state.defaultProvider),
          selectedPermissionMode: state.defaultPermissionMode,
          selectedWorkMode: "execute",
          newSessionModes: {},
          selectedEffort: previous ? sessionEffort(previous) : state.selectedEffort,
          newConversationRuntime,
          sessionRuntimes: releaseActiveSessionAcknowledgements(state),
        }
      })
    },

    async selectModel(model) {
      set({
        selectedModel: model.id,
        selectedProvider: model.providerName,
      })
    },

    async selectPermissionMode(permissionMode) {
      const generation = ++defaultSettingsGeneration
      const navigationGeneration = primaryNavigationGeneration
      set((state) => ({ pendingModeChanges: { ...state.pendingModeChanges, new: true } }))
      try {
        const request = defaultSettingsWrite.then(() =>
          window.desktop.sessions.setDefaultPermissionMode({ permissionMode })
        )
        defaultSettingsWrite = request.then(
          () => undefined,
          () => undefined
        )
        await request
        if (generation !== defaultSettingsGeneration) return
        set((state) => ({
          defaultPermissionMode: permissionMode,
          ...(!state.activeSessionId && navigationGeneration === primaryNavigationGeneration
            ? {
                selectedPermissionMode: permissionMode,
                newSessionModes: { ...state.newSessionModes, permissionMode },
              }
            : {}),
        }))
      } catch (error) {
        if (generation !== defaultSettingsGeneration) return
        toast.error("批准方式未能保存", errorMessage(error))
      } finally {
        if (generation === defaultSettingsGeneration)
          set((state) => ({ pendingModeChanges: { ...state.pendingModeChanges, new: false } }))
      }
    },

    selectWorkMode(workMode) {
      set((state) => ({
        selectedWorkMode: workMode,
        newSessionModes: { ...state.newSessionModes, workMode },
      }))
    },

    async updateSessionWorkMode(sessionId, workMode, isCurrent) {
      await updateModes({ sessionId, workMode }, isCurrent)
    },

    async updateSessionModel(sessionId, model, isCurrent) {
      const generation = nextRuntimeConfigGeneration(sessionId)
      const previousContextWindow =
        get().activeSessionId === sessionId ? get().contextUsageSnapshot?.contextWindow : undefined
      const session = await window.desktop.sessions.updateModel({
        sessionId,
        model: model.id,
        provider: model.providerName,
      })
      if (isCurrent && !isCurrent()) return
      if (runtimeConfigGeneration.get(sessionId) !== generation) return
      set((state) => ({
        sessions: upsertSession(state.sessions, session),
        selectedModel: state.activeSessionId === sessionId ? session.model : state.selectedModel,
        selectedProvider:
          state.activeSessionId === sessionId
            ? sessionProvider(session, model.providerName)
            : state.selectedProvider,
        sessionView:
          state.sessionView?.session.id === sessionId
            ? { ...state.sessionView, session }
            : state.sessionView,
      }))
      if (get().activeSessionId === sessionId) {
        void get().refreshContextUsage({
          refresh: true,
          ...(previousContextWindow != null ? { previousContextWindow } : {}),
        })
      }
    },

    async updateSessionPermissionMode(sessionId, permissionMode, isCurrent) {
      await updateModes({ sessionId, permissionMode }, isCurrent)
    },

    async updateSessionEffort(sessionId, effort, isCurrent) {
      const generation = nextRuntimeConfigGeneration(sessionId)
      const session = await window.desktop.sessions.updateEffort({ sessionId, effort })
      if (isCurrent && !isCurrent()) return
      if (runtimeConfigGeneration.get(sessionId) !== generation) return
      set((state) => ({
        sessions: upsertSession(state.sessions, session),
        selectedEffort:
          state.activeSessionId === sessionId ? sessionEffort(session) : state.selectedEffort,
        sessionView:
          state.sessionView?.session.id === sessionId
            ? { ...state.sessionView, session }
            : state.sessionView,
      }))
    },

    async updateSessionPluginSelection(sessionId, preferences, isCurrent) {
      const generation = (pluginSelectionGeneration.get(sessionId) ?? 0) + 1
      pluginSelectionGeneration.set(sessionId, generation)
      const session = await window.desktop.sessions.updatePluginSelection({ sessionId, ...preferences })
      if (isCurrent && !isCurrent()) return
      if (pluginSelectionGeneration.get(sessionId) !== generation) return
      set((state) => ({
        sessions: upsertSession(state.sessions, session),
        sessionView:
          state.sessionView?.session.id === sessionId
            ? { ...state.sessionView, session }
            : state.sessionView,
      }))
    },

    selectEffort(effort) {
      set({ selectedEffort: effort.trim() ? effort.trim() : null })
    },

    async openSession(sessionId) {
      if (!sessionId) return
      advancePrimaryNavigation()
      await openPrimarySession(sessionId)
    },

    async resyncActiveSessionSnapshot(options) {
      const sessionId = get().activeSessionId
      if (!sessionId) return
      const runtime = get().sessionRuntimes[sessionId]
      if (
        Object.values(runtime?.operations ?? {}).some(
          (operation) => operation.kind === "open-session" && operation.phase === "pending"
        )
      )
        return
      try {
        const known = selectActiveSessionRecord(get()) ?? undefined
        if (usesDirectSessionRead(known)) {
          await context.readDirectSession?.(true)
          return
        }
        const navigation = primaryNavigationGeneration
        const view = await window.desktop.sessions.openTemporary(sessionId)
        if (get().activeSessionId !== sessionId || navigation !== primaryNavigationGeneration) return
        if (!usesDirectSessionRead(view.session)) get().applySessionUpdate(view)
      } catch (error) {
        // A resync is only a recovery read. It must not replace a user-owned open error.
        if (options?.throwOnError) throw error
      }
    },

    async startConversationFrom(session) {
      advancePrimaryNavigation()
      void window.desktop.sessions.unbindHostSession?.().catch(() => undefined)
      clearPersistedActiveSessionId()
      const workspace = resolveSessionWorkspace(get().projects, session)
      const newConversationRuntime = createEmptySessionRuntime()
      const permissionMode = sessionPermissionMode(session, get().defaultPermissionMode)
      const workMode = sessionWorkMode(session)
      set((state) => ({
        activeSessionId: null,
        sessionView: null,
        ...workspace,
        selectedModel: session.model,
        selectedProvider: sessionProvider(session, get().defaultProvider),
        selectedPermissionMode: permissionMode,
        selectedWorkMode: workMode,
        newSessionModes: { permissionMode, workMode },
        selectedEffort: sessionEffort(session),
        selectedProjectGit: false,
        selectedProjectGitCheckedAt: null,
        branch: null,
        branches: [],
        newConversationRuntime,
        sessionRuntimes: releaseActiveSessionAcknowledgements(state),
      }))
      if (workspace.selectedProject) await get().selectProject(workspace.selectedProject)
    },

    async forkSession(sessionId, options) {
      if (!sessionId) throw new Error("会话 ID 不能为空")
      const navigationOwnerSessionId = get().activeSessionId
      const navigationOwnerGeneration = primaryNavigationGeneration
      const session = await window.desktop.sessions.fork({
        sessionId,
        ...(options?.beforeMessageId ? { beforeMessageId: options.beforeMessageId } : {}),
        ...(options?.afterMessageId ? { afterMessageId: options.afterMessageId } : {}),
      })
      set((state) => ({
        sessions: upsertSession(state.sessions, session),
        archivedSessions: state.archivedSessions.filter((item) => item.id !== session.id),
      }))
      if (
        primaryNavigationGeneration === navigationOwnerGeneration &&
        get().activeSessionId === navigationOwnerSessionId
      ) {
        await get().openSession(session.id)
      }
      return session
    },

    async renameSession(sessionId, title) {
      const normalizedTitle = title.replace(/\s+/g, " ").trim()
      if (!normalizedTitle) return
      const session = await window.desktop.sessions.rename({ sessionId, title: normalizedTitle })
      set((state) => ({
        sessions: upsertSession(state.sessions, session),
        sessionView:
          state.sessionView?.session.id === sessionId
            ? { ...state.sessionView, session }
            : state.sessionView,
      }))
    },

    async togglePinSession(sessionId) {
      const existing = get().sessions.find((session) => session.id === sessionId)
      if (!existing) return
      const session = await window.desktop.sessions.setPinned({
        sessionId,
        pinned: !isSessionPinned(existing),
      })
      set((state) => ({
        sessions: upsertSession(state.sessions, session),
        sessionView:
          state.sessionView?.session.id === sessionId
            ? { ...state.sessionView, session }
            : state.sessionView,
      }))
    },

    async archiveSession(sessionId) {
      const existing = get().sessions.find((session) => session.id === sessionId)
      if (!existing) return
      const invalidatesPrimaryNavigation = get().activeSessionId === sessionId
      if (invalidatesPrimaryNavigation) advancePrimaryNavigation()
      const archived = await window.desktop.sessions.archive(sessionId)
      const isActive = get().activeSessionId === sessionId
      set((state) => ({
        ...(isActive ? resolveSessionWorkspace(state.projects, existing) : {}),
        sessions: state.sessions.filter((session) => session.id !== sessionId),
        archivedSessions: upsertSession(state.archivedSessions, archived),
        activeSessionId: isActive ? null : state.activeSessionId,
        sessionView: isActive ? null : state.sessionView,
        sessionRuntimes: removeSessionRuntimes(state.sessionRuntimes, new Set([sessionId])),
        selectedModel: isActive ? existing.model : state.selectedModel,
        selectedProvider: isActive
          ? sessionProvider(existing, state.defaultProvider)
          : state.selectedProvider,
        selectedPermissionMode: isActive
          ? sessionPermissionMode(existing, state.defaultPermissionMode)
          : state.selectedPermissionMode,
        selectedWorkMode: isActive ? "execute" : state.selectedWorkMode,
        selectedEffort: isActive ? sessionEffort(existing) : state.selectedEffort,
      }))
      if (isActive) {
        clearPersistedActiveSessionId()
        const project = get().selectedProject
        if (project) await get().selectProject(project)
      }
    },

    async deleteSession(sessionId) {
      const existing =
        get().sessions.find((session) => session.id === sessionId) ??
        get().archivedSessions.find((session) => session.id === sessionId)
      if (!existing) return
      const invalidatesPrimaryNavigation = get().activeSessionId === sessionId
      if (invalidatesPrimaryNavigation) advancePrimaryNavigation()
      const deletedSessionIds = await window.desktop.sessions.delete(sessionId)
      const deleted = new Set(deletedSessionIds)
      const activeSessionId = get().activeSessionId
      const isActive = activeSessionId !== null && deleted.has(activeSessionId)
      set((state) => ({
        ...(isActive ? resolveSessionWorkspace(state.projects, existing) : {}),
        sessions: state.sessions.filter((session) => !deleted.has(session.id)),
        activity: forgetSessionActivity(state.activity, deleted),
        ...forgetSessionGoals(state, deleted),
        archivedSessions: state.archivedSessions.filter((session) => !deleted.has(session.id)),
        activeSessionId: isActive ? null : state.activeSessionId,
        sessionView:
          state.sessionView && deleted.has(state.sessionView.session.id) ? null : state.sessionView,
        sessionRuntimes: removeSessionRuntimes(state.sessionRuntimes, deleted),
        composerDraftsByScope: Object.fromEntries(
          Object.entries(state.composerDraftsByScope).filter(
            ([scope]) => !deleted.has(scope.replace(/^session:/, ""))
          )
        ),
        selectedModel: isActive ? existing.model : state.selectedModel,
        selectedProvider: isActive
          ? sessionProvider(existing, state.defaultProvider)
          : state.selectedProvider,
        selectedPermissionMode: isActive
          ? sessionPermissionMode(existing, state.defaultPermissionMode)
          : state.selectedPermissionMode,
        selectedWorkMode: isActive ? "execute" : state.selectedWorkMode,
        selectedEffort: isActive ? sessionEffort(existing) : state.selectedEffort,
      }))
      saveActivityPersistence(get().activity)
      if (isActive) {
        clearPersistedActiveSessionId()
        const project = get().selectedProject
        if (project) await get().selectProject(project)
      }
    },

    startSession: createStartSessionAction(context, {
      navigationGeneration: () => primaryNavigationGeneration,
      advancePrimaryNavigation,
      openPrimarySession,
    }),

    refreshContextUsage(options) {
      const generation = ++contextUsageGeneration
      const state = get()
      const cwd =
        state.sessionView?.session.cwd ??
        state.selectedProject?.path ??
        state.outsideProjectWorkspaceRoot
      const sessionId = state.activeSessionId ?? undefined
      const request = (async (): Promise<boolean | void> => {
        let parsed: ReturnType<typeof parseDesktopContextUsageSnapshot> = null
        try {
          const fromCatalog = options?.fromCatalog ? await options.fromCatalog : undefined
          if ((get().activeSessionId ?? undefined) !== sessionId) return
          if (generation !== contextUsageGeneration) return latestContextUsageRequest
          if (fromCatalog !== undefined) {
            parsed = parseDesktopContextUsageSnapshot(fromCatalog)
          } else if (cwd && typeof window.desktop.sessions.getContextUsage === "function") {
            parsed = parseDesktopContextUsageSnapshot(
              await window.desktop.sessions.getContextUsage({
                cwd,
                ...(sessionId ? { sessionId } : {}),
                ...(options?.refresh !== undefined ? { refresh: options.refresh } : {}),
                ...(options?.previousContextWindow !== undefined
                  ? { previousContextWindow: options.previousContextWindow }
                  : {}),
              })
            )
          }
        } catch {
          // 保留上次成功快照，由显式打开面板的调用方显示失败。
        }
        if ((get().activeSessionId ?? undefined) !== sessionId) return
        // 后台刷新接替了同会话读取时，让面板等待最新结果，不能提前结束加载。
        if (generation !== contextUsageGeneration) return latestContextUsageRequest
        if (!parsed) return false
        set({ contextUsageSnapshot: parsed })
        return true
      })()
      latestContextUsageRequest = request
      return request
    },
  }

}

function removeSessionRuntimes(
  runtimes: Record<string, DesktopSessionRuntime>,
  sessionIds: Set<string>
): Record<string, DesktopSessionRuntime> {
  return Object.fromEntries(
    Object.entries(runtimes).filter(([sessionId]) => !sessionIds.has(sessionId))
  )
}

function abandonOpenSessionOperations(runtime: DesktopSessionRuntime): DesktopSessionRuntime {
  const operations = Object.fromEntries(
    Object.entries(runtime.operations).filter(([, operation]) => operation.kind !== "open-session")
  )
  return Object.keys(operations).length === Object.keys(runtime.operations).length
    ? runtime
    : { ...runtime, operations }
}

function releaseActiveSessionAcknowledgements(
  state: Pick<DesktopSessionState, "activeSessionId" | "sessionRuntimes">
): DesktopSessionState["sessionRuntimes"] {
  const sessionId = state.activeSessionId
  if (!sessionId) return state.sessionRuntimes
  return {
    ...state.sessionRuntimes,
    [sessionId]: releaseAcknowledgedRuntime(
      state.sessionRuntimes[sessionId] ?? createEmptySessionRuntime()
    ),
  }
}
