import { useBrowserPageStore } from "../browser-pages"
import { withProjectClient } from "./helpers"
import { toast } from "@renderer/lib/toast"
import { forgetSessionActivity } from "./activity-state"
import { saveActivityPersistence } from "./activity-persistence"
import { errorMessage } from "./error-state"
import { forgetSessionGoals } from "./goal-actions"
import {
  isSessionPinned,
  resolveSessionWorkspace,
  sessionEffort,
  sessionPermissionMode,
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
import { clearPersistedActiveSessionId, writeLastPermissionMode } from "./persistence"
import { createStartSessionAction } from "./start-session-action"
import { releaseAcknowledgedRuntime } from "./session-view-state"
import { parseDesktopContextUsageSnapshot } from "@shared/parse-context-usage-snapshot"
import { sidebarQuery } from "./sidebar-query"
import { destroyOwnedTemporary, ordinarySessionWrite } from "./ordinary-operation"
import { saveComposerRecovery } from "./composer-recovery"
import { desktopSessionRecord } from "@shared/session-view"
import type { SessionRecord, SessionWriteOperation } from "@vykor/protocol"
import { VykorApiError } from "@rzx/client"
import type {
  DesktopSessionRuntime,
  DesktopSessionState,
  DesktopStoreContext,
  SessionActions,
} from "./types"

interface SessionActionsContext extends DesktopStoreContext {
  scheduleSelectedProjectGitRefresh: (force: boolean) => void
  readDirectSession: (refresh?: boolean) => Promise<void>
}

type OpenSessionResult = "applied" | "cancelled" | "failed"

export function createSessionActions(context: SessionActionsContext): SessionActions {
  const { get, set, projectDetailsCoordinator } = context
  let approvalRevision = 0
  let primaryNavigationGeneration = 0
  let contextUsageGeneration = 0
  let latestContextUsageRequest: Promise<boolean | void> | undefined
  const runtimeConfigGeneration = new Map<string, number>()
  const pluginSelectionGeneration = new Map<string, number>()
  const nextRuntimeConfigGeneration = (sessionId: string): number => {
    const generation = (runtimeConfigGeneration.get(sessionId) ?? 0) + 1
    runtimeConfigGeneration.set(sessionId, generation)
    return generation
  }
  const writeSession = async (
    sessionId: string,
    operation: SessionWriteOperation,
    submit: Parameters<typeof ordinarySessionWrite<SessionRecord>>[3],
    isCurrent?: () => boolean
  ) => {
    const state = get()
    const session =
      state.sessionView?.session.id === sessionId
        ? state.sessionView.session
        : [...state.sessions, ...state.archivedSessions].find((item) => item.id === sessionId)
    const active = state.activeSessionId === sessionId
    const selection = primaryNavigationGeneration
    const record = await ordinarySessionWrite(
      sessionId,
      operation,
      {
        access:
          state.sessionReadAccess?.sessionID === sessionId ? state.sessionReadAccess : undefined,
        isCurrent: () =>
          (!active || primaryNavigationGeneration === selection) && (!isCurrent || isCurrent()),
      },
      submit
    )
    return desktopSessionRecord(record, session?.workspaceMode === "outside_project")
  }
  const advancePrimaryNavigation = (): number => {
    primaryNavigationGeneration += 1
    return primaryNavigationGeneration
  }
  const openPrimarySession = async (sessionId: string): Promise<OpenSessionResult> => {
    const navigationGeneration = primaryNavigationGeneration
    const projectSelectionGeneration = projectDetailsCoordinator.beginSelection()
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
      await context.readDirectSession(true)
      const view = get().sessionView
      if (view?.session.id !== sessionId || navigationGeneration !== primaryNavigationGeneration)
        return "cancelled"
      if (projectDetailsCoordinator.ownsSelection(projectSelectionGeneration))
        set((state) => resolveSessionWorkspace(state.projects, view.session))

      get().markActivitySessionRead(sessionId)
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
          get().activeSessionId === sessionId &&
          get().selectedProject?.id === projectId &&
          projectDetailsCoordinator.ownsDetails(projectId, projectDetailsGeneration)
        const inspectProject = async () => {
          try {
            const details = await withProjectClient((projects, signal) => projects.inspect({ path }, { signal }))
            if (!isCurrent()) return "cancelled"
            set((state) => ({
              projects: upsertProject(state.projects, details.project),
              selectedProject: details.project,
              selectedProjectGit:
                details.git ?? Boolean(details.branch || details.branches?.length),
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
        void inspectProject()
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
        if (
          state.activeSessionId !== sessionId ||
          navigationGeneration !== primaryNavigationGeneration
        ) {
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

  return {
    async startNewConversation() {
      advancePrimaryNavigation()
      void window.desktop.sessions.unbindHostSession?.().catch(() => undefined)
      clearPersistedActiveSessionId()
      const newConversationRuntime = createEmptySessionRuntime()
      set((state) => {
        const previous = state.sessions.find((session) => session.id === state.activeSessionId)
        const previousProvider = previous ? sessionProvider(previous, state.selectedProvider) : null
        return {
          activeSessionId: null,
          sessionView: null,
          contextUsageSnapshot: null,
          selectedModel: previous?.model ?? state.selectedModel ?? state.defaultModel,
          selectedProvider: previous
            ? previousProvider
            : (state.selectedProvider ?? state.defaultProvider),
          newSessionModelSelection: previous
            ? { model: previous.model, provider: previousProvider }
            : state.newSessionModelSelection,
          selectedPermissionMode: state.lastPermissionMode ?? state.defaultPermissionMode,
          newSessionPermissionMode: state.lastPermissionMode,
          selectedEffort: previous ? sessionEffort(previous) : state.selectedEffort,
          newConversationRuntime,
          sessionRuntimes: releaseActiveSessionAcknowledgements(state),
        }
      })
    },

    async selectModel(model) {
      set(state => ({
        selectedModel: model.id,
        selectedProvider: model.providerName,
        ...(!state.activeSessionId && { newSessionModelSelection: { model: model.id, provider: model.providerName } }),
      }))
    },

    async selectPermissionMode(permissionMode, source) {
      approvalRevision++
      writeLastPermissionMode(sidebarQuery.connection?.libraryID, permissionMode)
      set(state => ({
        lastPermissionMode: permissionMode,
        newSessionPermissionMode: permissionMode,
        ...(!state.activeSessionId && { selectedPermissionMode: permissionMode }),
        ...(source === "settings" && { defaultPermissionMode: permissionMode }),
      }))
    },

    async updateSessionModel(sessionId, model, isCurrent) {
      const generation = nextRuntimeConfigGeneration(sessionId)
      const previousContextWindow =
        get().activeSessionId === sessionId ? get().contextUsageSnapshot?.contextWindow : undefined
      const session = await writeSession(
        sessionId,
        "session.configure",
        (connection, input, options) =>
          connection.configure(
            { ...input, model: model.id, provider: model.providerName },
            options
          ),
        isCurrent
      )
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
      if (get().pendingModeChanges[sessionId]) throw new Error("批准方式正在保存，请稍后再试。")
      const connection = sidebarQuery.connection
      const revision = ++approvalRevision
      set((state) => ({ pendingModeChanges: { ...state.pendingModeChanges, [sessionId]: true } }))
      try {
        const session = await writeSession(
          sessionId,
          "session.configure",
          (connection, target, options) =>
            connection.configure({ ...target, permissionMode }, options),
          isCurrent
        )
        if (connection !== sidebarQuery.connection || connection?.signal.aborted || (isCurrent && !isCurrent())) return
        const confirmed = sessionPermissionMode(session, get().defaultPermissionMode)
        const remember = revision === approvalRevision && confirmed === permissionMode
        if (remember) writeLastPermissionMode(connection?.libraryID, confirmed)
        set((state) => ({
          sessions: upsertSession(state.sessions, session),
          ...(remember && { lastPermissionMode: confirmed, newSessionPermissionMode: confirmed }),
          ...(state.activeSessionId === sessionId || (!state.activeSessionId && remember)
            ? { selectedPermissionMode: confirmed }
            : {}),
          sessionView:
            state.sessionView?.session.id === sessionId
              ? { ...state.sessionView, session }
              : state.sessionView,
        }))
      } catch (error) {
        toast.error("批准方式未能保存", errorMessage(error))
        throw error
      } finally {
        set((state) => ({ pendingModeChanges: { ...state.pendingModeChanges, [sessionId]: false } }))
      }
    },

    async updateSessionEffort(sessionId, effort, isCurrent) {
      const generation = nextRuntimeConfigGeneration(sessionId)
      const session = await writeSession(
        sessionId,
        "session.configure",
        (connection, input, options) => connection.configure({ ...input, effort }, options),
        isCurrent
      )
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
      const session = await writeSession(
        sessionId,
        "session.configure",
        (connection, input, options) => connection.configure({ ...input, ...preferences }, options),
        isCurrent
      )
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
        await context.readDirectSession(true)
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
      const provider = sessionProvider(session, get().defaultProvider)
      set((state) => ({
        activeSessionId: null,
        sessionView: null,
        ...workspace,
        selectedModel: session.model,
        selectedProvider: provider,
        newSessionModelSelection: { model: session.model, provider },
        selectedPermissionMode: permissionMode,
        newSessionPermissionMode: permissionMode,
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
      const session = await writeSession(
        sessionId,
        "session.fork",
        async (connection, input, request) => {
          await get().restoreComposerRecovery()
          const key = JSON.stringify([
            get().sessionView?.libraryID,
            sessionId,
            options?.beforeMessageId,
            options?.afterMessageId,
          ])
          const previous = get().pendingForks[key]
          const forkID =
            typeof previous === "string"
              ? previous
              : (previous?.forkID ?? "fork-" + crypto.randomUUID())
          const prepared = await connection.prepare(
            {
              ...input,
              ...options,
              forkID,
              ...(typeof previous === "object"
                ? { recovery: previous.recovery }
                : typeof previous === "string"
                  ? { libraryID: JSON.parse(key)[0] }
                  : {}),
            },
            request
          )
          set((state) => ({
            pendingForks: { ...state.pendingForks, [key]: { forkID, recovery: prepared.recovery } },
          }))
          if (!(await saveComposerRecovery(get())))
            throw new Error("分支创建记录未保存，本次未提交。")
          request.signal.throwIfAborted()
          if (
            navigationOwnerSessionId === sessionId &&
            primaryNavigationGeneration !== navigationOwnerGeneration
          )
            throw new Error("原会话选择已切换，请核对后重试。")
          const forget = () => {
            set((state) => {
              if (
                (typeof state.pendingForks[key] === "string"
                  ? state.pendingForks[key]
                  : (state.pendingForks[key] as { forkID: string } | undefined)?.forkID) !== forkID
              )
                return state
              const { [key]: _, ...pendingForks } = state.pendingForks
              return { pendingForks }
            })
            void saveComposerRecovery(get())
          }
          try {
            const saved = await connection.fork(prepared, request)
            forget()
            return saved
          } catch (error) {
            if (
              error instanceof VykorApiError &&
              error.status === 410 &&
              (error.body as { code?: unknown } | null)?.code === "ordinary_fork_deleted"
            )
              forget()
            throw error
          }
        }
      )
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
      const session = await writeSession(
        sessionId,
        "session.rename",
        (connection, input, options) =>
          connection.rename({ ...input, title: normalizedTitle }, options)
      )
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
      const session = await writeSession(sessionId, "session.pin", (connection, input, options) =>
        connection.pin({ ...input, pinned: !isSessionPinned(existing) }, options)
      )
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
      const archived = await writeSession(
        sessionId,
        "session.archive",
        (connection, input, options) => connection.archive(input, options)
      )
      releaseSessionBrowser(sessionId)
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
      const state = get()
      // 删除只需要连接和临时会话的恢复标记；不借用会话订阅记录，
      // 免它的取消开关把已经办成的删除判成失败。
      const expected = {
        recovery:
          state.sessionReadAccess?.sessionID === sessionId
            ? state.sessionReadAccess.recovery
            : undefined,
      }
      const deletedSessionIds =
        existing.storage === "memory"
          ? await destroyOwnedTemporary(sessionId, expected, existing.parentId).then(() => [
              sessionId,
            ])
          : await ordinarySessionWrite(
              sessionId,
              "session.delete",
              expected,
              (connection, input, options) => connection.delete(input, options)
            )
      const deleted = new Set(deletedSessionIds)
      for (const id of deleted) releaseSessionBrowser(id)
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
      projectSelection: projectDetailsCoordinator.currentSelection,
      ownsProjectSelection: projectDetailsCoordinator.ownsSelection,
      advancePrimaryNavigation,
      openPrimarySession,
    }),

    refreshContextUsage(options) {
      const generation = ++contextUsageGeneration
      const state = get()
      const sessionId = state.activeSessionId ?? undefined
      const connection = sidebarQuery.connection
      const access =
        state.sessionReadAccess?.sessionID === sessionId ? state.sessionReadAccess : undefined
      const request = (async (): Promise<boolean | void> => {
        let parsed: ReturnType<typeof parseDesktopContextUsageSnapshot> = null
        try {
          const fromCatalog = options?.fromCatalog ? await options.fromCatalog : undefined
          if ((get().activeSessionId ?? undefined) !== sessionId) return
          if (generation !== contextUsageGeneration) return latestContextUsageRequest
          if (fromCatalog !== undefined) {
            parsed = parseDesktopContextUsageSnapshot(fromCatalog)
          } else if (connection && !state.selectedProject?.localOnly) {
            parsed = parseDesktopContextUsageSnapshot(
              (
                await connection.contextUsage(
                  {
                    ...(sessionId
                      ? { sessionID: sessionId }
                      : state.workspaceMode === "project"
                        ? { projectId: state.selectedProject?.id }
                        : {}),
                    ...(options?.refresh !== undefined ? { refresh: options.refresh } : {}),
                    ...(options?.previousContextWindow !== undefined
                      ? { previousContextWindow: options.previousContextWindow }
                      : {}),
                  },
                  { signal: access?.signal }
                )
              ).snapshot
            )
          }
        } catch {
          // 保留上次成功快照，由显式打开面板的调用方显示失败。
        }
        if (
          (get().activeSessionId ?? undefined) !== sessionId ||
          connection?.signal.aborted ||
          access?.signal.aborted
        )
          return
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

function releaseSessionBrowser(sessionId: string): void {
  useBrowserPageStore.getState().removeScope("session:" + sessionId)
  void globalThis.window?.desktop?.browser?.updateTab?.({ action: "release", sessionId }).catch(() => undefined)
}
