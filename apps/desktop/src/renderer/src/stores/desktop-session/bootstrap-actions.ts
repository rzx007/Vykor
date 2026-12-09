import { normalizeApprovalMode } from "@rzx/client"
import {
  isRetryableSessionConnectionError,
  type DesktopBootstrapData,
  type DesktopProject,
  type DesktopSessionConnectResult,
  type DesktopSessionHostInfo,
  type DesktopWorkspaceMode,
} from "@shared/session-types"
import { disabledDesktopAttachmentSupport, normalizeDesktopAttachmentSupport, resolveDesktopAttachmentSupport } from "@shared/attachment-types"

import {
  beginScopedOperation,
  errorMessage,
  failScopedOperation,
  removeScopedOperation,
} from "./error-state"
import { resolveInitialProject, sessionProvider, sortSessions } from "./helpers"
import { clearPersistedActiveSessionId, readPersistedActiveSessionId } from "./persistence"
import type { BootstrapActions, DesktopSessionState, DesktopStoreContext } from "./types"
import { createInitialState } from "./initial-state"
import { clearComposerRecovery, readComposerRecovery } from "./composer-recovery"
import { reconcileSubmittedDrafts } from "./composer-draft-state"
import { reconcileRuntimeWithView } from "./session-view-state"
import { acceptSidebarRow, createActivityState } from "./activity-state"
import { readActivityPersistence } from "./activity-persistence"
import { sidebarQuery } from "./sidebar-query"
import { usesDirectSessionRead } from "./session-observation"
import { selectActiveSessionRecord } from "./selectors"

const emptySidebarScope = { sessions: new Set<string>(), projects: new Set<string>() }
export function createBootstrapActions(context: DesktopStoreContext): BootstrapActions {
  const { get, set } = context
  let generation = 0
  let runtimeGeneration = 0
  let storageGeneration = 0
  let startup: { dataRootGeneration: number; result: Promise<void> } | undefined
  let needsInitialSnapshot = true
  let pendingClosures: Set<string> | undefined
  let requestRecovery: (() => void) | undefined

  let recovery: typeof startup
  let recoveredInputs: { dataRootGeneration: number; ids: Set<string> } | undefined
  const restoreComposerRecovery = (): Promise<void> => {
    if (get().composerRecoveryReady) return Promise.resolve()
    const dataRootGeneration = storageGeneration
    if (recovery?.dataRootGeneration === dataRootGeneration) return recovery.result
    if (recoveredInputs?.dataRootGeneration !== dataRootGeneration)
      recoveredInputs = { dataRootGeneration, ids: new Set<string>() }
    const restoredInputIds = recoveredInputs.ids
    const apply = (recovered: Awaited<ReturnType<typeof readComposerRecovery>>): void => {
      if (dataRootGeneration !== storageGeneration) return
      set((state) => {
        const sessionRuntimes = { ...state.sessionRuntimes }
        for (const [sessionId, restored] of Object.entries(recovered.sessionRuntimes)) {
          const current = sessionRuntimes[sessionId] ?? restored
          const pendingPromptSubmissions = { ...state.sessionRuntimes[sessionId]?.pendingPromptSubmissions }
          for (const [id, pending] of Object.entries(restored.pendingPromptSubmissions)) {
            if (!restoredInputIds.has(id) && !pendingPromptSubmissions[id]) pendingPromptSubmissions[id] = pending
            restoredInputIds.add(id)
          }
          sessionRuntimes[sessionId] = { ...current, pendingPromptSubmissions }
        }
        const merged = {
          composerDraftsByScope: { ...recovered.composerDraftsByScope, ...state.composerDraftsByScope },
          goalComposersByScope: { ...recovered.goalComposersByScope, ...state.goalComposersByScope },
          pendingForks: { ...recovered.pendingForks, ...state.pendingForks },
          sessionRuntimes,
        }
        const view = state.sessionView
        if (view && sessionRuntimes[view.session.id]) {
          merged.composerDraftsByScope = reconcileSubmittedDrafts(merged, view).composerDraftsByScope
          sessionRuntimes[view.session.id] = reconcileRuntimeWithView(sessionRuntimes[view.session.id], view)
        }
        return { ...merged, composerRecoveryReady: true }
      })
    }
    const result = readComposerRecovery().then(apply).catch(() => undefined).finally(() => {
      if (recovery?.result === result) recovery = undefined
    })
    recovery = { dataRootGeneration, result }
    return result
  }

  const refresh = async (initial = false, initialHost?: DesktopSessionHostInfo, sidebarOnly = false): Promise<void> => {
    const revision = ++generation
    const dataRootGeneration = storageGeneration
    const restoredSessionId = initial ? readPersistedActiveSessionId() : null
    const operationId = globalThis.crypto.randomUUID()
    set(state => ({
      appOperations: beginScopedOperation(state.appOperations, {
        id: operationId, kind: "project-action", sessionId: null,
        target: "refresh-bootstrap", startedAt: Date.now(),
      }),
    }))
    try {
      const api = window.desktop.sessions
      const host = initialHost ?? await api.hostInfo()
      if (revision !== generation || dataRootGeneration !== storageGeneration) return
      const closed = new Set<string>()
      pendingClosures = closed
      let descriptor: DesktopSessionConnectResult
      try {
        descriptor = await api.connect()
      } finally {
        if (pendingClosures === closed) pendingClosures = undefined
      }
      if (revision !== generation || dataRootGeneration !== storageGeneration) return
      if ("retryableError" in descriptor) throw new TypeError(descriptor.retryableError)
      if (closed.has(descriptor.connectionId)) throw new TypeError("后台窗口连接已关闭。")
      const previousConnection = sidebarQuery.connection
      const connection = sidebarQuery.connect(descriptor)
      const directoryCursor = get().activity.cursor
      const listsReady = connection.list(host)
      let runtimeReady: Promise<unknown> | undefined
      if (!sidebarOnly || connection !== previousConnection) {
        const runtimeRevision = ++runtimeGeneration
        const isCurrent = () => !connection.signal.aborted &&
          runtimeRevision === runtimeGeneration && dataRootGeneration === storageGeneration
        set({ modelCatalogStatus: "loading" })
        const modelsReady = Promise.all([listsReady, connection.writeAccess()]).then(async ([lists, access]) => {
          if (!isCurrent()) return
          const { workspaceMode, selectedProject } = get()
          const project = workspaceMode === "project" && !selectedProject?.localOnly
            ? lists.projects.find(item => item.id === selectedProject?.id) : undefined
          const fallback = project ?? (!access.outsideProject ? lists.projects[0] : undefined)
          const catalog = await connection.models(fallback ? { projectId: fallback.id } : {})
          if (!isCurrent()) return
          const models = catalog.models.map(({ provider, providerLabel, ...model }) => ({
            ...model, provider: providerLabel ?? provider, providerName: provider,
          }))
          const defaultModel = catalog.model ?? null
          const defaultProvider = catalog.provider ?? null
          const defaultPermissionMode = normalizeApprovalMode(catalog.approvalMode) ?? "ask"
          const state = get()
          const recent = mostRecentSessionSelection({ models, sessions: state.sessions })
          set({
            modelCatalogStatus: "ready",
            models,
            defaultModel,
            defaultProvider,
            defaultPermissionMode,
            ...(!state.activeSessionId ? {
              selectedModel: recent.model ?? defaultModel,
              selectedProvider: recent.provider ?? defaultProvider,
              selectedPermissionMode: state.newSessionModes.permissionMode ?? defaultPermissionMode,
            } : {}),
          })
        }).catch(() => {
          if (isCurrent()) set({ modelCatalogStatus: "error" })
        })
        const attachmentsReady = connection.capabilities({ reuseHandshake: true }).then(capabilities => {
          if (!isCurrent()) return
          set({
            attachmentSupport: resolveDesktopAttachmentSupport(capabilities, { isPackaged: false, forceDisable: host.attachmentsDisabled === true }),
          })
        }).catch(() => undefined)
        runtimeReady = Promise.all([modelsReady, attachmentsReady])
      }
      const received = await listsReady
      if (revision !== generation || dataRootGeneration !== storageGeneration || connection.signal.aborted) return
      set(state => {
        const current = (row: { id: string }) => acceptSidebarRow(state.activity, row.id, directoryCursor)
        const lists = { ...received, sessions: received.sessions.filter(current), archivedSessions: received.archivedSessions.filter(current) }
        const data = {
          connected: true as const,
          ...lists,
          models: state.models,
          attachments: state.attachmentSupport,
          defaultModel: state.defaultModel,
          defaultProvider: state.defaultProvider ?? undefined,
          defaultPermissionMode: state.defaultPermissionMode,
          outsideProjectWorkspaceRoot: host.outsideProjectWorkspaceRoot,
        }
        const next = sidebarOnly ? { ...lists, loadStatus: "ready" as const }
          : applyBootstrapData(data, state.selectedProject, state.workspaceMode, null, null)
        return {
          ...next,
          sidebarScope: {
            sessions: new Set([...lists.sessions, ...lists.archivedSessions].map(item => item.id)),
            projects: new Set(lists.projects.map(item => item.id)),
          },
          ...(state.activeSessionId ? {
            selectedModel: state.selectedModel,
            selectedProvider: state.selectedProvider,
            selectedPermissionMode: state.selectedPermissionMode,
          } : {}),
        }
      })
      const lists = received
      if (lists.projects.length) {
        void (async () => {
          const available = new Map<string, boolean>()
          for (let offset = 0; offset < lists.projects.length; offset += 400) {
            if (revision !== generation || connection.signal.aborted) return
            const batch = lists.projects.slice(offset, offset + 400)
            const checks = await api.localProjectAvailability(batch.map(project => project.path))
            batch.forEach((project, index) => available.set(project.path, checks[index] === true))
          }
          if (revision !== generation || connection.signal.aborted) return
          set(state => ({
            projects: state.projects.map(project => ({ ...project, available: available.get(project.path) ?? project.available })),
          }))
        })().catch(() => undefined)
      }
      if (initial) {
        if (revision !== generation || connection.signal.aborted) return
        needsInitialSnapshot = false
        const sessionId = !get().activeSessionId && restoredSessionId === readPersistedActiveSessionId()
          ? restoredSessionId : null
        const selectedProject = get().selectedProject
        if (selectedProject && !selectedProject.localOnly)
          void get().selectProject(selectedProject).catch(() => undefined)
        if (!selectedProject?.localOnly && sessionId) {
          if (get().sessions.some(session => session.id === sessionId)) {
            await get().openSession(sessionId).catch(error => {
              if (revision !== generation || connection.signal.aborted) return
              set(state => ({
                appOperations: failScopedOperation(state.appOperations, operationId, errorMessage(error), Date.now()),
              }))
            })
          } else {
            clearPersistedActiveSessionId()
          }
        }
      }
      if (!initial) await runtimeReady
    } catch (error) {
      if (revision !== generation || dataRootGeneration !== storageGeneration) return
      const message = errorMessage(error)
      sidebarQuery.disconnect(message)
      set(state => ({
        loadStatus: "error",
        sidebarScope: emptySidebarScope,
        projects: [],
        sessions: [],
        archivedSessions: [],
        appOperations: failScopedOperation(state.appOperations, operationId, message, Date.now()),
      }))
      if (isRetryableSessionConnectionError(error)) requestRecovery?.()
      throw error
    } finally {
      set(state => {
        const operation = state.appOperations[operationId]
        if (operation?.phase !== "pending") return state
        return { appOperations: removeScopedOperation(state.appOperations, operationId) }
      })
    }
  }

  function attachDaemonEvents(): () => void {
    let retry: ReturnType<typeof setTimeout> | undefined
    let retryDelay = 1_500
    let running: Promise<void> | undefined
    let queued = false
    let detached = false
    let connectionId = sidebarQuery.connection?.readAccessId

    const scheduleReconnect = (immediate = false) => {
      if (detached || sidebarQuery.connection) return
      queued = true
      if (retry || running) return
      retry = setTimeout(reconnect, immediate ? 0 : retryDelay)
      if (!immediate) retryDelay = Math.min(retryDelay * 2, 15_000)
    }

    function reconnect(): void {
      retry = undefined
      queued = false
      if (detached || sidebarQuery.connection) return
      const generation = storageGeneration
      const attempt = refresh(needsInitialSnapshot).then(async () => {
        const state = get()
        if (!detached && generation === storageGeneration &&
            !usesDirectSessionRead(selectActiveSessionRecord(state) ?? undefined))
          await state.resyncActiveSessionSnapshot()
      }).catch(() => undefined).finally(() => {
        if (running !== attempt) return
        running = undefined
        if (sidebarQuery.connection) retryDelay = 1_500
        if (queued) scheduleReconnect()
      })
      running = attempt
    }

    requestRecovery = scheduleReconnect
    const clearLists = (): void => set({
      sidebarScope: emptySidebarScope, projects: [], sessions: [], archivedSessions: [],
      modelCatalogStatus: "idle", models: [], defaultModel: null, defaultProvider: null,
      defaultPermissionMode: "ask",
      attachmentSupport: disabledDesktopAttachmentSupport,
    })

    const detachSidebar = sidebarQuery.subscribe(() => {
      const connection = sidebarQuery.connection
      if (connection) {
        connectionId = connection.readAccessId
        queued = false
        clearTimeout(retry)
        retry = undefined
        if (!running) retryDelay = 1_500
      } else clearLists()
    })

    const detachStatus = window.desktop.sessions.onDaemonStatusChanged((daemonStatus) => {
      set({ daemonStatus })
      if (daemonStatus.phase === "ready" && !get().composerRecoveryReady) {
        const generation = storageGeneration
        void restoreComposerRecovery().then(async () => {
          if (generation === storageGeneration) await restoreComposerRecovery()
        })
      }
    })

    const detachData = window.desktop.sessions.onDataDirectoryChanged(() => {
      storageGeneration += 1
      needsInitialSnapshot = true
      connectionId = undefined
      pendingClosures = undefined
      running = undefined
      queued = false
      clearTimeout(retry)
      retry = undefined
      retryDelay = 1_500
      sidebarQuery.disconnect("后台数据目录已变化。")
      clearPersistedActiveSessionId()
      clearComposerRecovery()
      set({ ...createInitialState(), sidebarScope: emptySidebarScope })
      void get().initialize()
    })

    const detachConnectionClosed = window.desktop.sessions.onConnectionClosed(closedId => {
      pendingClosures?.add(closedId)
      if (connectionId !== closedId) return
      connectionId = undefined
      sidebarQuery.disconnect("后台连接已关闭，正在重新连接。")
      scheduleReconnect(true)
    })

    return () => {
      detached = true
      requestRecovery = undefined
      clearTimeout(retry)
      detachSidebar()
      detachStatus()
      detachData()
      detachConnectionClosed()
    }
  }

  return {
    initialize() {
      if (startup?.dataRootGeneration === storageGeneration) return startup.result
      if (get().loadStatus === "ready" || get().loadStatus === "loading") return Promise.resolve()
      const dataRootGeneration = storageGeneration
      const result = (async () => {
        set(state => ({
          loadStatus: "loading", sidebarScope: emptySidebarScope,
          ...(!state.activity.initialized && state.activity.cursor === 0
            ? { activity: createActivityState(readActivityPersistence()) } : {}),
        }))
        const api = window.desktop.sessions
        const host = await api.hostInfo()
        if (dataRootGeneration !== storageGeneration) return
        set({ outsideProjectWorkspaceRoot: host.outsideProjectWorkspaceRoot })
        const statusBeforeRead = get().daemonStatus
        void api.daemonStatus().then(daemonStatus => {
          if (dataRootGeneration === storageGeneration && get().daemonStatus === statusBeforeRead)
            set({ daemonStatus })
        }).catch(() => undefined)
        void restoreComposerRecovery()
        void refresh(true, host).catch(() => undefined)
      })().catch(() => {
        if (dataRootGeneration === storageGeneration) set({ loadStatus: "error" })
      }).finally(() => {
        if (startup?.result === result) startup = undefined
      })
      startup = { dataRootGeneration, result }
      return result
    },
    attachDaemonEvents,
    restoreComposerRecovery,
    refreshBootstrap: () => refresh(),
    refreshSidebar: () => refresh(false, undefined, true),
  }
}

export function applyBootstrapData(
  data: DesktopBootstrapData,
  currentProject: DesktopProject | null,
  workspaceMode: DesktopWorkspaceMode,
  preferredModel: string | null,
  preferredProvider: string | null
): Partial<DesktopSessionState> {
  const resolvedWorkspaceMode =
    workspaceMode === "project" && !currentProject?.localOnly && data.projects.length === 0
      ? "outside_project"
      : workspaceMode
  const selectedProject = resolveInitialProject(data, currentProject, resolvedWorkspaceMode)
  const preferredExists =
    preferredModel &&
    data.models.some(
      (item) => item.id === preferredModel && item.providerName === preferredProvider
    )
  const recentSelection = mostRecentSessionSelection(data)
  const model = preferredExists ? preferredModel : (recentSelection.model ?? data.defaultModel)
  const provider = preferredExists
    ? preferredProvider
    : (recentSelection.provider ?? data.defaultProvider ?? null)
  return {
    loadStatus: "ready",
    projects: data.projects,
    sessions: sortSessions(data.sessions),
    archivedSessions: sortSessions(data.archivedSessions),
    models: data.models,
    attachmentSupport: normalizeDesktopAttachmentSupport(data.attachments),
    defaultModel: data.defaultModel,
    defaultProvider: data.defaultProvider ?? null,
    defaultPermissionMode: normalizeApprovalMode(data.defaultPermissionMode) ?? "ask",
    selectedModel: model,
    selectedProvider: provider,
    selectedPermissionMode: normalizeApprovalMode(data.defaultPermissionMode) ?? "ask",
    workspaceMode: resolvedWorkspaceMode,
    outsideProjectWorkspaceRoot: data.outsideProjectWorkspaceRoot,
    selectedProject,
  }
}

function mostRecentSessionSelection(data: Pick<DesktopBootstrapData, "sessions" | "models">): {
  model: string | null
  provider: string | null
} {
  const latest = data.sessions.reduce<DesktopBootstrapData["sessions"][number] | null>(
    (current, candidate) =>
      !current || candidate.updatedAt > current.updatedAt ? candidate : current,
    null
  )
  if (!latest) return { model: null, provider: null }
  const provider = sessionProvider(latest, null)
  if (!data.models.some((item) => item.id === latest.model && item.providerName === provider)) {
    return { model: null, provider: null }
  }
  return { model: latest.model, provider }
}
