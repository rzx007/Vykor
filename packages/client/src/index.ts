/** Browser-safe SDK for an existing Vykor daemon. */
export {
  VykorClient, HttpTransport, SseTransport, VykorApiError, normalizeDaemonBaseUrl,
  streamServerSentEvents, attachmentRangeHeader, responseArray, responseField,
} from "./transport/index.js";
export type { HttpTransportOptions, HttpRequestOptions, RawRequestOptions } from "./transport/index.js";
export { ProtocolClient, IncompatibleProtocolError } from "./protocol/index.js";
export { RuntimeResource, SessionResource, AttachmentResource, PermissionResource, JobResource, EventResource, FilesResource, ScheduleResource, SystemResource, createPromptRequestId } from "./resources/index.js";
export { SessionAccessResource } from "./resources/session/session-access-resource.js";
export { MaintenanceResource, type DaemonBackupResult, type DaemonRestartPreview } from "./resources/runtime/maintenance-resource.js";
export type { AttachmentGcResult, AttachmentIntegrityIssue, AttachmentIntegrityReport, AttachmentStorageRepairResult } from "@vykor/protocol";
export type { SessionAccessGrant, SessionAccessInput } from "@vykor/protocol";
export { TerminalResource } from "./resources/terminal/terminal-resource.js";
export { AuthResource, ProviderResource } from "./resources/index.js";
export type {
  AuthStatus, ConnectCatalogProviderInput, CustomProviderInput, CustomProviderModelInput,
  ProviderAuthConnectionStatus, ProviderConfigurationSnapshot, ProviderConnectionTestResult,
  ProviderDefaultModelSnapshot, ProviderInfo, RemoveProviderConnectionInput,
  UpdateCatalogProviderHeadersInput, UpdateProviderDefaultModelInput,
} from "@vykor/protocol";
export type {
  TerminalCreateRequest, TerminalEvent, TerminalReadRequest, TerminalReadResult, TerminalResizeRequest,
  TerminalRuntime, TerminalScope, TerminalSessionInfo, TerminalSessionStatus, TerminalShellPreferences,
  TerminalSignal, TerminalSignalRequest, TerminalSource, TerminalWriteRequest,
} from "@vykor/protocol";
export * from "./state/index.js";
export type * from "./types/index.js";
export type { AgentSessionViewTarget, OrdinaryPromptInput, OrdinarySessionCreateInput, SessionSubscriptionView } from "./resources/session/session-read-resource.js";
export type { PreparedScheduleRun } from "./resources/schedule/schedule-resource.js";
export { KnowledgeResource } from "./resources/index.js";
export { DevelopmentResource, ProjectResource } from "./resources/index.js";
export { ChannelResource } from "./resources/index.js";
export { McpResource, PluginResource, SkillResource } from "./resources/index.js";
export { PluginAppResource } from "./resources/index.js";
export { normalizeApprovalMode, isWorkMode, patchSessionRuntimeMetadata, readSessionRuntimeConfig } from "./configuration/runtime-configuration.js";
export {
  CURRENT_PROTOCOL_VERSION, checkProtocolCompatibility, supportsFeature, ProtocolValidationError,
  parseCreateSessionGoalInput, parseUpdateSessionGoalInput, parseGoalActionInput,
  readSessionModelRetryState, readSessionModelUsage, isSupersededModelPart,
  readWorkspaceChangesMetadata, readRuntimeMetadata,
} from "@vykor/protocol";
export type {
  ApprovalMode, WorkMode, ApprovalReviewRecord, SessionRuntimeConfig, SessionRuntimeConfigPatch,
  AgentEnvironmentCapabilities, ClientProtocolSupport, ProtocolCompatibility, ServerCapabilities,
  SessionModelRetryState, SessionModelUsageSummary, WorkspaceChangesMetadata, WorkspaceChangeFile,
  SearchSessionsOptions, SessionSearchResult, JsonValue,
  JobCapabilities, JobTarget, JobInputReceipt, JobListResult, JobKind, JobReadResult, JobStatus, JobWaitResult,
  OrdinaryPromptReceipt, OrdinaryPromptReconciliation,
  AttachmentDraftStatus,
  OrdinarySessionCreation, OrdinarySessionCreationReconciliation, OrdinarySessionModels,
  SessionActivityUpdate, SessionActivitySummary, SessionActivityState,
  CreateScheduledTaskInput, ScheduledActivityUpdate, ScheduledRunRecord, ScheduledRunRequestAccepted, ScheduledRunRequestResult,
  ScheduledTaskCreateRequest, ScheduledTaskCreateRequestResult,
  ScheduledTaskRecord, ScheduledTaskStatusSummary, UpdateScheduledTaskRequest,
  CheckPermissionSettingsInput, CheckRuntimeEnvironmentInput, IsolationSettings, OutputStyleInfo, PermissionDecision,
  PermissionSettingsRules, PermissionSettingsSnapshot, PortableSettings, PortableSettingsApplyInput, PortableSettingsPreview,
  RuntimeEnvironmentCheck, RuntimeEnvironmentConfig, RuntimeEnvironmentSettingsSnapshot, SaveRuntimeEnvironmentInput,
  SavedApprovalSummary, SettingsPreferences, UpdateSettingsPreferences,
  PersonalizationManagementSnapshot, PersonalizationMemoryPreferences, UpdatePersonalizationInput,
  GlobalInstructionsSnapshot, PersonalTextSnapshot, SavePersonalTextInput,
  ClearMemoryInput, FactReplacementResult, MemoryEntryRecord, MemoryListResponse, MemoryRevision,
  ProjectFactRecord, StartDreamResponse, UpdateMemoryEntryInput,
  GitReviewChangedFile, GitReviewChangesOptions, GitReviewChangesResult, GitReviewDiffScope, GitReviewFileDiffOptions,
  GitReviewFileDiffResult, GitReviewFileStatus, GitReviewRepositoryResult, HookInfo,
  ManagedGitWorktree, ManagedProjectInspection, ManagedProjectRecord, ProjectGitState,
  GitDetection, GitIdentity, GitIdentityEdit, ProjectGitSettings, ProjectGitSettingsInput, UpdateProjectGitIdentityInput,
  ChannelDeliveryRecord, ChannelRuntimeControlInput, ChannelRuntimeStatus, ChannelStatusSnapshot,
  FeishuAllowInput, FeishuChannelSnapshot, FeishuComposedSnapshot, FeishuConnectInput,
  FeishuPatchInput, FeishuRegistrationRequestInput, FeishuRegistrationRequestResult,
  FeishuRegistrationSnapshot, FeishuRegistrationStartInput,
  McpConfigOperationResult, McpOAuthLoginInput, McpOAuthLoginResponse, McpOAuthStatusSnapshot,
  McpRuntimeStatus, McpRuntimeSyncResult, McpServerSummary, OAuthOperationEvent, OAuthOperationView,
  PluginArchivePreview, PluginGitPreview, PluginInfo, PluginRuntimeStatus, ReloadPluginsResponse,
  MarketplaceAddSourceRequest, MarketplaceCancelRequest, MarketplaceCancelResponse, MarketplaceCatalog,
  MarketplaceCatalogRequest, MarketplaceInstallRequest, MarketplaceOperation, MarketplacePreview,
  MarketplacePreviewRequest, MarketplaceSourceEnabledRequest, MarketplaceSourcesResponse,
  SkillMarketplaceEntry, SkillMarketplaceInstallInput,
  ApprovedDesktopCatalog, ApprovedDesktopResourceRequest, DesktopContributionEntry, DesktopContributionResource,
  ClosePluginAppInput, OpenPluginAppInput, PluginAppActionResponse, PluginAppCatalogResponse, PluginAppConversationRequest,
  PluginAppRecord, PluginAppResourceNotice, PluginAppResourceWatch, PluginAppResponse, PluginAppRuntimeLease,
  PluginAppSource, PluginAppSubmissionReceipt, PluginAppToolRequest,
} from "@vykor/protocol";
