import type {
  DesktopDaemonStatus,
  DesktopModel,
  DesktopPermissionMode,
  DesktopWorkMode,
  DesktopProject,
  DesktopSessionRecord,
  DesktopSessionView,
  DesktopWorkspaceMode,
  SessionUserInputItem,
  SessionGoal,
  DesktopSessionGoalActionInput,
} from "@shared/session-types"
import type { DesktopAttachmentSupport } from "@shared/attachment-types"
import type { BrowserAnnotationRecord } from "@shared/browser-annotation"
import type {
  DesktopAttachmentDraft,
  DesktopAttachmentUploadEvent,
  DesktopPromptAttachmentInput,
  UploadDesktopAttachmentMemoryInput,
} from "@shared/attachment-types"
import type { DesktopContextUsageSnapshot } from "@shared/context-usage-types"
import type { StoreApi } from "zustand"
import type { ComposerDraftState, DesktopComposerDraft } from "./composer-draft-state"
import type { ComposerDocument } from "./composer-document"
import type { ProjectDetailsCoordinator } from "./project-details-coordinator"
import type { SessionReadAccess } from "./session-observation"

export type LoadStatus = "idle" | "loading" | "ready" | "error"

export interface SubmitPromptOptions {
  delivery?: "queue" | "steer"
  expectedActiveRunId?: string
  taskLocation?: "current" | "worktree"
  resumeCreationSessionId?: string
  document?: ComposerDocument
  attachments?: readonly DesktopAttachmentDraft[]
  target?: { sessionId: string; view: DesktopSessionView | null; access?: SessionReadAccess }
  contextItems?: readonly SessionUserInputItem[]
  draftTextSelectionIds?: string[]
}

export interface PendingPromptAttachmentSnapshot extends DesktopPromptAttachmentInput {
  mediaType: string
  sizeBytes: number
}

export interface PendingPromptSubmission {
  /** SDK-owned scope record; callers save and replay it without decoding. */
  recovery?: string
  libraryID?: string
  /** Temporary submissions stay with the original daemon memory owner. */
  clientID?: string
  creation?: import("@rzx/client").OrdinarySessionCreateInput
  interactiveUiEnabled?: true
  requireComputer?: true
  delivery?: "queue" | "steer"
  expectedActiveRunId?: string
  /** Serialized feedback shown in the composer; retries reuse the same snapshot. */
  browserAnnotationContext?: string | null
  draftAttachmentIds?: string[]
  draftTextSelectionIds?: string[]
  dismissed?: boolean
  draftDocument?: ComposerDocument
  pluginAppContextIds?: string[]
  id: string
  sessionId: string
  content: string
  items: SessionUserInputItem[]
  attachments: PendingPromptAttachmentSnapshot[]
  createdAt: number
  phase: "submitting" | "accepted" | "failed"
  placement: "transcript" | "queue"
  error?: string
}

export interface PendingPromptEdit {
  recovery?: string
  browserAnnotationContext?: string | null
  libraryID?: string
  id: string
  sessionId: string
  sourceMessageId: string
  content: string
  items: SessionUserInputItem[]
  attachments: DesktopPromptAttachmentInput[]
}

export interface QueuedPromptAction {
  sessionId: string
  inputId: string
  runId: string
  kind: "promote" | "cancel"
  phase: "pending" | "acknowledged" | "failed"
  error?: string
}

export type DesktopOperationPhase = "pending" | "acknowledged" | "failed"

export type DesktopOperationKind =
  | "create-session"
  | "open-session"
  | "send-prompt"
  | "edit-prompt"
  | "promote-prompt"
  | "cancel-prompt"
  | "interrupt-run"
  | "reply-permission"
  | "project-action"

export interface DesktopOperation {
  id: string
  kind: DesktopOperationKind
  phase: DesktopOperationPhase
  sessionId: string | null
  projectId?: string
  target?: string
  startedAt: number
  finishedAt?: number
  error?: string
}

export interface DesktopSessionRuntime {
  operations: Record<string, DesktopOperation>
  pendingPromptSubmissions: Record<string, PendingPromptSubmission>
  pendingPromptEdit: PendingPromptEdit | null
  queuedPromptActions: Record<string, QueuedPromptAction>
}

export interface DesktopRuntimeState {
  appOperations: Record<string, DesktopOperation>
  pendingForks: Record<string, string | { forkID: string; recovery: string }>
  projectOperations: Record<string, Record<string, DesktopOperation>>
  newConversationRuntime: DesktopSessionRuntime
  sessionRuntimes: Record<string, DesktopSessionRuntime>
}

export interface BootstrapActions {
  initialize: () => Promise<void>
  attachDaemonEvents: () => () => void
  restoreComposerRecovery: () => Promise<void>
  refreshBootstrap: () => Promise<void>
  refreshSidebar: () => Promise<void>
  refreshModelCatalog: () => Promise<void>
}

export interface ProjectActions {
  chooseProject: () => Promise<void>
  selectProject: (project: DesktopProject) => Promise<void>
  selectOutsideProject: () => void
  refreshSelectedProjectGit: (options?: { force?: boolean }) => Promise<boolean>
  checkoutBranch: (branch: string) => Promise<void>
  createAndCheckoutBranch: (branch: string) => Promise<void>
  renameProject: (path: string, name: string) => Promise<void>
  togglePinProject: (path: string) => Promise<void>
  setProjectDefaultShell: (path: string, shell: string | null) => Promise<void>
  removeProject: (path: string) => Promise<void>
  rebindProject: (projectId: string) => Promise<void>
}

export interface SessionActions {
  startNewConversation: () => Promise<void>
  selectModel: (model: DesktopModel) => Promise<void>
  selectPermissionMode: (mode: DesktopPermissionMode) => Promise<void>
  selectWorkMode: (mode: DesktopWorkMode) => void
  updateSessionWorkMode: (
    sessionId: string,
    workMode: DesktopWorkMode,
    isCurrent?: () => boolean
  ) => Promise<void>
  updateSessionModel: (
    sessionId: string,
    model: DesktopModel,
    isCurrent?: () => boolean
  ) => Promise<void>
  updateSessionPermissionMode: (
    sessionId: string,
    permissionMode: DesktopPermissionMode,
    isCurrent?: () => boolean
  ) => Promise<void>
  updateSessionEffort: (
    sessionId: string,
    effort: string,
    isCurrent?: () => boolean
  ) => Promise<void>
  selectEffort: (effort: string) => void
  updateSessionPluginSelection: (
    sessionId: string,
    preferences: { pluginAutoSelectionEnabled?: boolean; clearActivePlugin?: boolean },
    isCurrent?: () => boolean
  ) => Promise<void>
  openSession: (sessionId: string) => Promise<void>
  resyncActiveSessionSnapshot: (options?: { throwOnError?: boolean }) => Promise<void>
  startConversationFrom: (session: DesktopSessionRecord) => Promise<void>
  forkSession: (
    sessionId: string,
    options?: { beforeMessageId?: string; afterMessageId?: string }
  ) => Promise<DesktopSessionRecord>
  renameSession: (sessionId: string, title: string) => Promise<void>
  togglePinSession: (sessionId: string) => Promise<void>
  archiveSession: (sessionId: string) => Promise<void>
  deleteSession: (sessionId: string) => Promise<void>
  startSession: (content: string, options?: SubmitPromptOptions) => Promise<string | null>
  refreshContextUsage: (options?: {
    refresh?: boolean
    previousContextWindow?: number
    fromCatalog?: Promise<DesktopContextUsageSnapshot | null | undefined>
  }) => Promise<boolean | void>
}

export interface GoalComposerState {
  mode: boolean
  busy: boolean
  error: string | null
  maxAutoTurns: number
  tokenBudget?: string
  ordinaryDraft?: DesktopComposerDraft
  editingGoal?: Pick<SessionGoal, "id" | "revision">
  createdSessionId?: string
  creation?: import("@rzx/client").OrdinarySessionCreateInput
  request?: {
    fingerprint: string
    id: string
    recovery?: string
    libraryID?: string
    actionInput?: DesktopSessionGoalActionInput
  }
  dismissedGoalId?: string
}

export interface GoalActions {
  setGoalMode: (scope: string, active: boolean) => void
  setGoalAutoTurns: (scope: string, count: number) => void
  setGoalTokenBudget: (scope: string, value: string) => void
  dismissGoalError: (scope: string) => void
  dismissGoalBanner: (scope: string, goalId: string) => void
  refreshGoal: (sessionId: string) => Promise<void>
  submitGoal: (scope: string) => Promise<void>
  applyGoalAction: (
    sessionId: string,
    input: Pick<
      DesktopSessionGoalActionInput,
      | "action"
      | "additionalAutoTurns"
      | "questionId"
      | "response"
      | "tokenBudget"
      | "objectiveVersion"
    >
  ) => Promise<void>
}

export interface PromptActions {
  waitForPromptSubmissions(sessionId: string): Promise<void>
  /** 仅在内存中传递点击时的会话授权。省略时取本次尝试的授权，null 表示原点击没有可用授权。 */
  submitPromptSubmission: (
    submission: PendingPromptSubmission,
    mode?: "retry",
    computerAccess?: SessionReadAccess | null
  ) => Promise<void>
  retryPromptSubmission: (
    inputId: string,
    targetSessionId?: string,
    access?: import("./session-observation").SessionReadAccess
  ) => Promise<void>
  restoreFollowUp: (inputId: string, target?: SubmitPromptOptions["target"]) => Promise<boolean>
  dismissPromptSubmission: (inputId: string, targetSessionId?: string) => void
  sendMessage: (content: string, options?: SubmitPromptOptions) => Promise<void>
  editLatestMessage: (
    sourceMessageId: string,
    content: string,
    document?: ComposerDocument
  ) => Promise<void>
  interrupt: (target?: SubmitPromptOptions["target"]) => Promise<void>
  replyPermission: (
    permissionId: string,
    status: "approved" | "denied",
    decision?: "once",
    answer?: string,
    sessionId?: string,
    target?: { view: DesktopSessionView | null; access?: SessionReadAccess }
  ) => Promise<void>
}

export interface QueuedPromptActions {
  promoteQueuedPrompt: (
    inputId: string,
    queuedRunId: string,
    expectedActiveRunId: string,
    targetSessionId?: string,
    access?: SessionReadAccess
  ) => Promise<void>
  cancelQueuedPrompt: (
    inputId: string,
    queuedRunId: string,
    targetSessionId?: string,
    access?: SessionReadAccess
  ) => Promise<void>
}

export interface BrowserAnnotationDraftActions {
  putBrowserAnnotation: (scope: string, record: BrowserAnnotationRecord) => void
  updateBrowserAnnotationComment: (scope: string, id: string, comment: string) => void
  removeBrowserAnnotation: (scope: string, id: string) => void
  clearBrowserAnnotations: (scope: string) => void
}

export interface AttachmentActions {
  addImageFeedback: (
    scope: string,
    input: {
      original: Omit<UploadDesktopAttachmentMemoryInput, "draftId" | "taskId">
      marked: Omit<UploadDesktopAttachmentMemoryInput, "draftId" | "taskId">
      text: string
      originalAssetId?: string
    }
  ) => Promise<void>
  setComposerDraftText: (scope: string, text: string) => void
  setComposerDraftDocument: (scope: string, document: ComposerDocument) => void
  pickAttachmentFiles: (scope: string) => Promise<void>
  pickAttachmentImages: (scope: string) => Promise<void>
  addDroppedAttachments: (scope: string, files: readonly File[]) => Promise<void>
  addClipboardFiles: (scope: string, files: readonly File[]) => Promise<void>
  addClipboardAttachment: (
    scope: string,
    input: Omit<UploadDesktopAttachmentMemoryInput, "draftId" | "taskId">
  ) => Promise<void>
  addPastedTextAttachment: (scope: string, text: string) => Promise<void>
  showPastedTextAttachment: (scope: string, draftId: string) => Promise<void>
  cancelAttachment: (scope: string, draftId: string) => Promise<void>
  retryAttachment: (scope: string, draftId: string) => Promise<void>
  removeAttachment: (scope: string, draftId: string) => Promise<void>
  migrateComposerDraft: (fromScope: string, toScope: string) => void
  resetComposerDraft: (scope: string) => void
  applyAttachmentUploadEvent: (event: DesktopAttachmentUploadEvent) => void
}

export interface DesktopSessionState
  extends
    DesktopRuntimeState,
    BootstrapActions,
    ProjectActions,
    SessionActions,
    GoalActions,
    PromptActions,
    AttachmentActions,
    BrowserAnnotationDraftActions,
    QueuedPromptActions {
  composerDraftsByScope: ComposerDraftState["composerDraftsByScope"]
  goalsBySession: Record<string, SessionGoal | null>
  goalComposersByScope: Record<string, GoalComposerState>
  loadStatus: LoadStatus
  modelCatalogStatus: LoadStatus
  composerRecoveryReady: boolean
  sidebarScope?: { sessions: ReadonlySet<string>; projects: ReadonlySet<string> }
  daemonStatus: DesktopDaemonStatus
  projects: DesktopProject[]
  sessions: DesktopSessionRecord[]
  archivedSessions: DesktopSessionRecord[]
  models: DesktopModel[]
  attachmentSupport: DesktopAttachmentSupport
  defaultModel: string | null
  defaultProvider: string | null
  defaultPermissionMode: DesktopPermissionMode
  selectedModel: string | null
  selectedProvider: string | null
  newSessionModelSelection: { model: string; provider: string | null } | null
  selectedPermissionMode: DesktopPermissionMode
  selectedWorkMode: DesktopWorkMode
  newSessionModes: { permissionMode?: DesktopPermissionMode; workMode?: DesktopWorkMode }
  pendingModeChanges: Record<string, boolean>
  selectedEffort: string | null
  workspaceMode: DesktopWorkspaceMode
  outsideProjectWorkspaceRoot: string
  selectedProject: DesktopProject | null
  selectedProjectGit: boolean
  selectedProjectGitCheckedAt: number | null
  branch: string | null
  branches: string[]
  activeSessionId: string | null
  sessionView: DesktopSessionView | null
  sessionReadError?: string
  sessionReadAccess?: SessionReadAccess
  activity: import("./activity-state").ActivityState
  selectedScheduledTaskId: string | null
  applyActivityUpdate: (update: import("@shared/activity-types").DesktopActivityUpdate) => void
  markActivitySessionRead: (sessionId: string) => void
  contextUsageSnapshot: DesktopContextUsageSnapshot | null
  applySessionUpdate: (view: DesktopSessionView) => void
}

export interface DesktopStoreContext {
  set: StoreApi<DesktopSessionState>["setState"]
  get: StoreApi<DesktopSessionState>["getState"]
  projectDetailsCoordinator: ProjectDetailsCoordinator
}
