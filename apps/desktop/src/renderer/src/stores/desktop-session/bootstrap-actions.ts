import { importOtherLegacyBusinessData, recordLegacyBusinessScan } from "@renderer/lib/business-data"
import { normalizeApprovalMode } from "@rzx/client"
import type {
  DesktopBootstrapData,
  DesktopProject,
  DesktopSessionHostInfo,
  DesktopWorkspaceMode,
} from "@shared/session-types"
import { normalizeDesktopAttachmentSupport, resolveDesktopAttachmentSupport } from "@shared/attachment-types"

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
import { clearComposerRecovery, readComposerRecovery, readStoredComposerRecovery } from "./composer-recovery"
import { reconcileSubmittedDrafts } from "./composer-draft-state"
import { reconcileRuntimeWithView } from "./session-view-state"
import { acceptSidebarRow, createActivityState } from "./activity-state"
import { readActivityPersistence } from "./activity-persistence"
import { sidebarQuery } from "./sidebar-query"
import { usesDirectSessionRead } from "./session-observation"
import { selectActiveSessionRecord } from "./selectors"

const emptySidebarScope = { sessions: new Set<string>(), projects: new Set<string>() }
let storageGeneration = 0

export function createBootstrapActions(context: DesktopStoreContext): BootstrapActions {
  const { get, set } = context
  let generation = 0
  let runtimeGeneration = 0
  let startup: { dataRootGeneration: number; result: Promise<void> } | undefined

  let recovery: typeof startup
  let recoveredInputs: { dataRootGeneration: number; ids: Set<string> } | undefined
  const restoreComposerRecovery = (): Promise<void> => {
    if (get().composerRecoveryReady) return Promise.resolve()
    const dataRootGeneration = storageGeneration
    if (recovery?.dataRootGeneration === dataRootGeneration) return recovery.result
    if (recoveredInputs?.dataRootGeneration !== dataRootGeneration)
      recoveredInputs = { dataRootGeneration, ids: new Set<string>() }
    const restoredInputIds = recoveredInputs.ids
    const apply = (recovered: Awaited<ReturnType<typeof readComposerRecovery>>, ready: boolean): void => {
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
        return { ...merged, composerRecoveryReady: ready }
      })
    }
    const result = (async () => {
      apply(await readStoredComposerRecovery(), false)
      if (dataRootGeneration !== storageGeneration) return
      apply(await readComposerRecovery(), true)
    })().catch(() => undefined).finally(() => {
      if (recovery?.result === result) recovery = undefined
    })
    recovery = { dataRootGeneration, result }
    return result
  }

  const refresh = async (initial = false, initialHost?: DesktopSessionHostInfo, sidebarOnly = false, renew = false): Promise<void> => {
    const revision = ++generation
    const runtimeRevision = sidebarOnly ? undefined : ++runtimeGeneration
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
      if (renew) sidebarQuery.disconnect("正在重新申领会话凭据。")
      const credential = await api.readAccess(renew)
      if (revision !== generation) return
      const connection = sidebarQuery.connect(credential)
      const directoryCursor = get().activity.cursor
      const listsReady = connection.list(host)
      const runtimeReady = sidebarOnly ? undefined : listsReady.then(async lists => {
        const stateAtSelection = get()
        const selected = stateAtSelection.selectedProject
        const project = stateAtSelection.workspaceMode === "project" && !stateAtSelection.selectedProject?.localOnly
          ? lists.projects.find(item => item.id === selected?.id) : undefined
        const access = await connection.writeAccess()
        const fallback = project ?? (!access.outsideProject ? lists.projects[0] : undefined)
        const [catalog, capabilities] = await Promise.all([
          connection.models(fallback ? { projectId: fallback.id } : {}),
          connection.capabilities(),
        ])
        if (connection.signal.aborted || runtimeRevision !== runtimeGeneration || dataRootGeneration !== storageGeneration) return
        const models = catalog.models.map(({ provider, providerLabel, ...model }) => ({
          ...model, provider: providerLabel ?? provider, providerName: provider,
        }))
        const defaultModel = catalog.model ?? null
        const defaultProvider = catalog.provider ?? null
        const defaultPermissionMode = normalizeApprovalMode(catalog.approvalMode) ?? "ask"
        const state = get()
        const recent = mostRecentSessionSelection({ models, sessions: state.sessions })
        set({
          models,
          attachmentSupport: resolveDesktopAttachmentSupport(capabilities, { isPackaged: false, forceDisable: host.attachmentsDisabled === true }),
          defaultModel,
          defaultProvider,
          defaultPermissionMode,
          ...(!state.activeSessionId ? {
            selectedModel: recent.model ?? defaultModel,
            selectedProvider: recent.provider ?? defaultProvider,
            selectedPermissionMode: state.newSessionModes.permissionMode ?? defaultPermissionMode,
          } : {}),
        })
      }).catch(() => undefined)
      const received = await listsReady
      if (revision !== generation || connection.signal.aborted) return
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
      if (revision !== generation) return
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
      throw error
    } finally {
      set(state => {
        const operation = state.appOperations[operationId]
        if (operation?.phase !== "pending") return state
        return { appOperations: removeScopedOperation(state.appOperations, operationId) }
      })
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
        void api.daemonStatus().then(daemonStatus => set({ daemonStatus })).catch(() => undefined)
        void restoreComposerRecovery()
        void importOtherLegacyBusinessData().then(recordLegacyBusinessScan).catch(() => undefined)
        void refresh(true, host).catch(() => undefined)
      })().catch(() => {
        if (dataRootGeneration === storageGeneration) set({ loadStatus: "error" })
      }).finally(() => {
        if (startup?.result === result) startup = undefined
      })
      startup = { dataRootGeneration, result }
      return result
    },
    restoreComposerRecovery,
    refreshBootstrap: () => refresh(),
    refreshSidebar: renew => refresh(false, undefined, true, renew),
  }
}

export function attachDesktopDaemonStatusEvents(context: DesktopStoreContext): () => void {
  const clearLists = (): void => context.set({
    sidebarScope: emptySidebarScope, projects: [], sessions: [], archivedSessions: [],
  })
  const detachSidebar = sidebarQuery.subscribe(() => {
    if (!sidebarQuery.connection) clearLists()
  })
  const detachStatus = window.desktop.sessions.onDaemonStatusChanged((daemonStatus) => {
    const connection = sidebarQuery.connection
    if (connection && (daemonStatus.phase !== "ready" || daemonStatus.url !== connection.baseUrl))
      sidebarQuery.disconnect("后台连接已变化。")
    context.set({ daemonStatus })
    if (daemonStatus.phase === "ready" && !context.get().composerRecoveryReady) {
      const generation = storageGeneration
      void context.get().restoreComposerRecovery().then(async () => {
        if (generation === storageGeneration) await context.get().restoreComposerRecovery()
      })
    }
  })
  const detachData = window.desktop.sessions.onDataDirectoryChanged(() => {
    storageGeneration += 1
    sidebarQuery.disconnect("后台数据目录已变化。")
    clearPersistedActiveSessionId()
    clearComposerRecovery()
    context.set({ ...createInitialState(), sidebarScope: emptySidebarScope })
    void context.get().initialize()
  })
  const detachRestart = window.desktop.sessions.onDaemonRestarted(() => {
    sidebarQuery.disconnect("后台已重启。")
    void context.get().refreshBootstrap().then(async () => {
      const state = context.get()
      // Ordinary views already observe the replacement SDK connection.
      if (!usesDirectSessionRead(selectActiveSessionRecord(state) ?? undefined))
        await state.resyncActiveSessionSnapshot()
    }, () => undefined)
  })
  return () => {
    detachSidebar()
    detachStatus()
    detachData()
    detachRestart()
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
