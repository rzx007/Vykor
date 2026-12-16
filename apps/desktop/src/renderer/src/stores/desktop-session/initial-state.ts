import type { DesktopDaemonStatus } from "@shared/session-types"
import { disabledDesktopAttachmentSupport } from "@shared/attachment-types"

import { createEmptySessionRuntime } from "./operation-state"
import { emptyComposerDraftState } from "./composer-draft-state"
import { createActivityState } from "./activity-state"
import { readActivityPersistence } from "./activity-persistence"
import type {
  BootstrapActions,
  AttachmentActions,
  BrowserAnnotationDraftActions,
  DesktopRuntimeState,
  DesktopSessionState,
  ProjectActions,
  PromptActions,
  QueuedPromptActions,
  SessionActions,
  GoalActions,
} from "./types"

const initialDaemonStatus: DesktopDaemonStatus = {
  phase: "idle",
  message: "等待连接 daemon",
  updatedAt: Date.now(),
}

function createInitialDaemonStatus(): DesktopDaemonStatus {
  return initialDaemonStatus
}

export function createInitialRuntimeState(): DesktopRuntimeState {
  return {
    appOperations: {},
    pendingForks: {},
    projectOperations: {},
    newConversationRuntime: createEmptySessionRuntime(),
    sessionRuntimes: {},
  }
}

export function createInitialState(): Omit<
  DesktopSessionState,
  | keyof BootstrapActions
  | keyof AttachmentActions
  | keyof BrowserAnnotationDraftActions
  | keyof ProjectActions
  | keyof SessionActions
  | keyof GoalActions
  | keyof PromptActions
  | keyof QueuedPromptActions
  | "applySessionUpdate"
  | "applyActivityUpdate"
  | "markActivitySessionRead"
> {
  return {
    loadStatus: "idle" as const,
    modelCatalogStatus: "idle" as const,
    composerRecoveryReady: false,
    sidebarScope: undefined,
    goalsBySession: {},
    goalComposersByScope: {},
    daemonStatus: createInitialDaemonStatus(),
    projects: [],
    sessions: [],
    archivedSessions: [],
    models: [],
    attachmentSupport: disabledDesktopAttachmentSupport,
    defaultModel: null,
    defaultProvider: null,
    defaultPermissionMode: "ask" as const,
    selectedModel: null,
    selectedProvider: null,
    newSessionModelSelection: null,
    selectedPermissionMode: "ask" as const,
    lastPermissionMode: undefined,
    newSessionPermissionMode: undefined,
    pendingModeChanges: {},
    selectedEffort: null,
    workspaceMode: "project" as const,
    outsideProjectWorkspaceRoot: "",
    selectedProject: null,
    selectedProjectGit: false,
    selectedProjectGitCheckedAt: null,
    branch: null,
    branches: [],
    activeSessionId: null,
    sessionView: null,
    sessionReadAccess: undefined,
    sessionReadError: undefined,
    activity: createActivityState(readActivityPersistence()),
    selectedScheduledTaskId: null,
    contextUsageSnapshot: null,
    ...emptyComposerDraftState(),
    ...createInitialRuntimeState(),
  }
}
