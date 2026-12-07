/** External consumer of the public daemon SDK. */
import { VykorClient, CURRENT_PROTOCOL_VERSION, checkProtocolCompatibility, supportsFeature,
  VykorApiError, IncompatibleProtocolError, SessionSyncController, syncEvents, waitForRun,
  applyEvent, createInitialClientState, selectFirstPendingPermission, type ModelProviderInfo, type SkillSnapshot,
  type CreateClientSessionInput, type UploadAttachmentInput, type ReplyPermissionInput,
  type SessionRunRecord, type AdmitClientPromptInput,
  type SessionActivityUpdate,
  FilesResource, type SessionDirectoryResult, type SessionFileInfo, type SessionTextFileResult,
  type SessionFindFilesResult, type SessionSearchFilesResult, type SessionFileSearchMatch,
  type SessionFileListOptions, type SessionFileReadOptions, type SessionFileFindOptions,
  type SessionFileSearchOptions, type SessionFileErrorCode,
  ScheduleResource, type ScheduledRunRecord, type ScheduledTaskRecord, type ScheduledTaskStatusSummary,
  type CreateScheduledTaskInput, type PreparedScheduleRun, type ScheduledRunRequestAccepted, type ScheduledRunRequestResult,
  type ScheduledTaskCreateRequest, type ScheduledTaskCreateRequestResult, type UpdateScheduledTaskRequest,
  SystemResource, type OutputStyleInfo, type PermissionDecision,
  type PermissionSettingsSnapshot, type PortableSettings, type PortableSettingsPreview,
  type RuntimeEnvironmentSettingsSnapshot,
  KnowledgeResource, type MemoryListResponse, type ProjectFactRecord,
  DevelopmentResource, ProjectResource, type GitReviewChangesResult, type ManagedGitWorktree, type ManagedProjectRecord,
  type ProjectGitSettings, type UpdateProjectGitIdentityInput,
  ChannelResource, type ChannelRuntimeStatus, type ChannelStatusSnapshot,
  McpResource, type McpServerSummary, type OAuthOperationEvent,
  PluginResource, type MarketplaceCatalog, type PluginArchivePreview, type PluginInfo,
  PluginAppResource, type PluginAppActionResponse, type PluginAppSource,
  SkillResource, type SkillMarketplaceEntry,
} from "@rzx/client";
// @ts-expect-error product data is not part of the lifecycle SDK
import type { NoteRecord } from "@rzx/client";

export async function consumePluginAppReceipt(client: VykorClient, source: PluginAppSource, signal: AbortSignal): Promise<PluginAppActionResponse> {
  const apps: PluginAppResource = client.pluginApps;
  return await apps.getAction({ source, requestId: "original-request" }, { signal });
}

export async function consumeOrdinaryTemporaryApi(client: VykorClient, signal: AbortSignal): Promise<void> {
  const target = await client.session.prepare({ sessionID: "temporary-original" }, { signal, temporary: true });
  await client.session.createTemporary({ ...target, projectId: "project" }, { signal });
  await client.session.temporaryStatus(target, { signal });
  await client.session.forkSideChat({ ...target, sessionID: "temporary-side", parentSessionID: target.sessionID }, { signal });
  await client.session.destroyTemporary(target, { signal });
  // @ts-expect-error internal identity fields are not public call parameters
  await client.session.temporaryStatus({ sessionID: target.sessionID, clientID: "owner" }, { signal });
}

export async function consumeOrdinaryRun(client: VykorClient, sessionID: string, signal: AbortSignal) {
  const receipt = await client.session.prompt({ sessionID, text: "Summarize the project" }, { signal });
  if (receipt.runID) {
    const result = await client.session.waitForRun({ sessionID, runID: receipt.runID }, { signal });
    const run: SessionRunRecord = result.run;
    return { run, messages: result.messages };
  }
}

export async function consumePublicApi(client: VykorClient, signal: AbortSignal): Promise<void> {
  const capabilities = await client.protocol.capabilities({ signal });
  const compatible = checkProtocolCompatibility(capabilities, { version: CURRENT_PROTOCOL_VERSION });
  if (!compatible.compatible) throw new IncompatibleProtocolError(capabilities, "different protocol");
  const health = await client.protocol.health({ signal });
  if (!health.ok) throw new VykorApiError("unhealthy", 503, health);
  const models: ModelProviderInfo[] = await client.runtime.listModels({ signal });
  const skills: SkillSnapshot = await client.runtime.listSkills({ signal });
  await client.runtime.listAgentPersonas({ signal });
  const input: CreateClientSessionInput = { cwd: "/workspace", model: models[0]!.models[0]!.id };
  const session = await client.sessions.create(input, { signal });
  const files: FilesResource = client.files;
  const listOptions: SessionFileListOptions = { path: ".", limit: 20, signal };
  const readOptions: SessionFileReadOptions = { maxBytes: 4096, signal };
  const findOptions: SessionFileFindOptions = { pattern: "**/*.ts", path: "src", limit: 10, signal };
  const searchOptions: SessionFileSearchOptions = { query: "literal [text]", include: "**/*.ts", caseSensitive: false, limit: 10, signal };
  const directory: SessionDirectoryResult = await files.list(session.id, listOptions);
  const file: SessionFileInfo = await files.stat(session.id, "README.md", { signal });
  const text: SessionTextFileResult = await files.readText(session.id, "README.md", readOptions);
  const found: SessionFindFilesResult = await files.find(session.id, findOptions);
  const searched: SessionSearchFilesResult = await files.search(session.id, searchOptions);
  const matches: SessionFileSearchMatch[] = searched.matches;
  const filePaths: string[] = found.files;
  const fileError: SessionFileErrorCode = "file_forbidden";
  void [directory.entries, file.sizeBytes, file.modifiedAt, text.encoding, matches, filePaths, fileError];
  await client.sessions.update(session.id, { title: "Agent lifecycle" }, { signal });
  await client.runtime.getSessionMcp(session.id, { signal });
  const upload: UploadAttachmentInput = { displayName: "input.txt", body: new Uint8Array([1]) };
  const asset = await client.attachments.upload(upload);
  await client.attachments.get(asset.id, { signal });
  await client.attachments.download(asset.id, { signal, range: { start: 0, end: 20 } });
  const draft = await client.attachments.draftStatus({ draftID: "draft" }, { signal });
  if (draft.status === "ready") await client.attachments.getScoped({ assetID: draft.asset.id }, { signal });
  const discardedAsset = await client.attachments.discardDraft({ assetID: asset.id }, { signal });
  discardedAsset.id satisfies string;
  const discardedDraft = await client.attachments.discardDraft({ draftID: "draft" }, { signal });
  discardedDraft.status satisfies "unknown" | "uploading" | "failed" | "discarded" | "ready";
  const prompt: AdmitClientPromptInput = { id: "stable-input", items: [{ type: "text", text: "Inspect the project" }] };
  selectFirstPendingPermission(createInitialClientState(), session.id);
  const snapshot = await client.sessions.getState(session.id, { signal });
  // @ts-expect-error application snapshot extensions are private
  snapshot.pluginApps;
  const admission = await client.sessions.admitPrompt(session.id, prompt, { signal });
  if (admission.run) {
    const result = await waitForRun(client, { sessionId: session.id, runId: admission.run.id, signal });
    const run: SessionRunRecord = result.run;
    void [run, result.messages];
    await client.sessions.interrupt(session.id, { expectedRunId: run.id, signal });
    await client.sessions.resumeInterruptedRun(session.id, run.id, { id: "resume-once" }, { signal });
  }
  const decision: ReplyPermissionInput = { status: "denied" };
  await client.permissions.list({ sessionId: session.id, signal });
  await client.permissions.reply("permission", decision, { signal });
  await client.permissions.reply("question", { status: "approved", decision: "once", answer: "继续" }, { signal });
  const jobs = await client.jobs.list({ sessionId: session.id, signal });
  const target = { kind: "agent" as const, jobId: "child", runId: "exact-run" };
  await client.jobs.read(target, { sessionId: session.id, signal });
  await client.jobs.wait(target, { sessionId: session.id }, { signal });
  await client.jobs.send(target, { sessionId: session.id, data: "continue" }, { signal });
  await client.jobs.cancel(target, { sessionId: session.id }, { signal });
  // @ts-expect-error agent job commands must select an exact run
  await client.jobs.cancel({ kind: "agent", jobId: "child" }, { sessionId: session.id });
  const controller = new SessionSyncController({ client, sessionId: session.id, signal, generation: 1, onUpdate: () => {} });
  void [controller, jobs.errors, skills, supportsFeature(capabilities, "jobs")];
  for await (const update of syncEvents(client, { sessionId: session.id, signal })) {
    if (update.event) applyEvent(createInitialClientState(), update.event);
    break;
  }
  await client.sessions.getState(session.id, { signal });
  await client.sessions.listMessages(session.id, { signal });
  await client.sessions.fork(session.id, {}, { signal });
  await client.sessions.compact(session.id, { signal });
  await client.sessions.rewind(session.id, { count: 1 }, { signal });
  await client.sessions.archive(session.id, { signal });
  await client.sessions.delete(session.id, { signal });
}

export async function readScheduledTasks(client: VykorClient, signal: AbortSignal) {
  const schedule: ScheduleResource = client.schedule;
  const status: ScheduledTaskStatusSummary = await schedule.getStatus({ signal });
  const tasks: ScheduledTaskRecord[] = await schedule.list({ status: "active" }, { signal });
  const runs: ScheduledRunRecord[] = await schedule.listRuns({ taskId: tasks[0]?.id, unread: false, limit: 20 }, { signal });
  return { status, tasks, runs };
}

export async function writeScheduledTask(client: VykorClient, input: CreateScheduledTaskInput, signal: AbortSignal) {
  const creation: ScheduledTaskCreateRequest = { libraryID: await client.session.library({ signal }), requestId: crypto.randomUUID() };
  const task = await client.schedule.create(input, { signal, creation });
  const creationReceipt: ScheduledTaskCreateRequestResult = await client.schedule.reconcileCreate(creation, { signal });
  const edit: UpdateScheduledTaskRequest = { status: "paused", expectedUpdatedAt: task.updatedAt };
  const updated = await client.schedule.update({ taskId: task.id, ...edit }, { signal });
  const prepared: PreparedScheduleRun = await client.schedule.prepareRun({ taskId: updated.id }, { signal });
  const accepted: ScheduledRunRequestAccepted = await client.schedule.trigger(prepared, { signal });
  await client.schedule.setRunUnread({ runId: accepted.runId, unread: false }, { signal });
  const checked: ScheduledRunRequestResult = await client.schedule.reconcileRun(prepared, { signal });
  await client.schedule.remove({ taskId: task.id }, { signal });
  // @ts-expect-error editing must match the revision of the task read by the caller
  await client.schedule.update({ taskId: task.id, name: "changed" }, { signal });
  return { checked, creationReceipt };
}

export async function consumeSystemSettings(client: VykorClient, signal: AbortSignal) {
  const system: SystemResource = client.system;
  const settings: Record<string, unknown> = await system.getSettings({ signal });
  const updated = await system.patchSettings({ path: "plugins.enabled", value: false }, { signal });
  const preferences = await system.preferences({ signal });
  await system.updatePreferences({ showReasoning: !preferences.showReasoning }, { signal });
  const approvals = await client.permissions.listApprovalSummaries({ signal });
  if (approvals[0]) await client.permissions.revokeSavedApproval(approvals[0].id, { signal });
  const providerConfiguration = await client.providers.configuration({ signal });
  const providerConnections = await client.auth.providerConnections({ signal });
  const profile: string = await system.getProfileStatus({ signal });
  const initialized: string = await system.initProfile({ signal });
  const styles: OutputStyleInfo[] = await system.listOutputStyles({ signal });
  const cwd = "/daemon-workspace";
  const runtime: RuntimeEnvironmentSettingsSnapshot = await system.runtimeEnvironment({ cwd }, { signal });
  await system.checkRuntimeEnvironment({ cwd, config: runtime.effective }, { signal });
  await system.saveRuntimeEnvironment({ cwd, config: null, expected: runtime.projectConfig }, { signal });
  const permissions: PermissionSettingsSnapshot = await system.permissionSettings({ cwd }, { signal });
  const decision: PermissionDecision = await system.checkPermissionSettings({
    cwd, toolName: "Read", path: "README.md", permission: permissions.permission,
  }, { signal });
  const portable: PortableSettings = await system.exportPortable({ signal });
  const preview: PortableSettingsPreview = await system.previewPortable(portable, { signal });
  await system.applyPortable({
    libraryID: preview.libraryID, value: preview.value, expected: preview.baseline, categories: ["general"],
  }, { signal });
  const personalization = await system.personalization({ projectId: "project" }, { signal });
  await system.updatePersonalization({
    projectId: personalization.projectId, value: personalization.effective, expected: personalization.configured,
  }, { signal });
  return { settings, updated, profile, initialized, styles, decision, providerConfiguration, providerConnections };
}

export async function consumeProjectKnowledge(client: VykorClient, cwd: string, signal: AbortSignal) {
  const knowledge: KnowledgeResource = client.knowledge;
  const memory: MemoryListResponse = await knowledge.listMemory({ cwd, signal });
  const facts: ProjectFactRecord[] = (await knowledge.listFacts({ cwd, signal })).facts;
  const context = await knowledge.getContextStatus({ cwd, signal });
  return { memory, facts, context };
}

export async function consumeWorkspace(client: VykorClient, sessionId: string, signal: AbortSignal) {
  const projects: ProjectResource = client.projects;
  const development: DevelopmentResource = client.development;
  const records: ManagedProjectRecord[] = await projects.list({ signal });
  const worktrees: ManagedGitWorktree[] = await projects.listWorktrees({ signal });
  const changes: GitReviewChangesResult = await development.changes({ sessionId, scope: "staged" }, { signal });
  return { records, worktrees, changes };
}

export async function consumeDesktopGitSettings(client: VykorClient, projectId: string, signal: AbortSignal) {
  const selection = { projectId, environment: "native" } as const;
  const settings: ProjectGitSettings = await client.projects.gitSettings(selection, { signal });
  if (!settings.projectIdentity) return settings;
  const update: UpdateProjectGitIdentityInput = { ...selection, target: settings.target, scope: "project",
    expectedName: settings.projectIdentity.configuredName, expectedEmail: settings.projectIdentity.configuredEmail,
    name: "Example", email: "git@example.com" };
  return client.projects.updateGitIdentity(update, { signal });
}

export async function consumeChannels(client: VykorClient, signal: AbortSignal) {
  const channels: ChannelResource = client.channels;
  const runtime: ChannelRuntimeStatus = await channels.runtimeStatus({ signal });
  const status: ChannelStatusSnapshot = await channels.getStatus({ connector: "feishu", limit: 10 }, { signal });
  await channels.getFeishuRegistrationRequest({ instanceId: "instance", requestId: "original", expectedAttempt: 0 }, { signal });
  await channels.cancelFeishuRegistration({ instanceId: "instance", expectedAttempt: 1 }, { signal });
  return { runtime, status };
}

export async function consumeMcp(client: VykorClient, loginId: string, signal: AbortSignal) {
  const mcp: McpResource = client.mcp;
  const servers: McpServerSummary[] = (await mcp.list({ signal })).servers;
  await mcp.getLoginRequest({ name: "example", requestId: "request", oauthInstanceId: "instance" }, { signal });
  for await (const event of mcp.watchLogin(loginId, { signal })) {
    const update: OAuthOperationEvent = event;
    if (update.event === "mcp.oauth.login.completed") break;
  }
  return servers;
}

export async function consumePlugins(client: VykorClient, cwd: string, archive: File, signal: AbortSignal) {
  const resource: PluginResource = client.plugins;
  const plugins: PluginInfo[] = (await resource.list({ cwd, signal })).plugins;
  const preview: PluginArchivePreview = await resource.previewArchive({ cwd, archive }, { signal });
  const installed = await resource.installArchive({
    cwd, archive, expectedArchiveDigest: preview.archiveDigest, approvedPermissions: preview.requestedPermissions,
  }, { signal });
  const catalog: MarketplaceCatalog = await resource.marketplaceCatalog({ cwd, refresh: true }, { signal });
  return { plugins, preview, installed, catalog };
}

export async function consumeSkillMarketplace(client: VykorClient, signal: AbortSignal) {
  const resource: SkillResource = client.skills;
  const skills: SkillMarketplaceEntry[] = await resource.listSkillMarketplace({ signal });
  return skills;
}

export async function readOrdinaryActivity(client: VykorClient, signal: AbortSignal): Promise<string[]> {
  for await (const update of client.session.activity({ signal })) {
    const baseline: SessionActivityUpdate = update;
    return baseline.sessions.map(({ session }) => session.id);
  }
  return [];
}

export async function consumeOrdinarySessionOperations(client: VykorClient, sessionID: string, signal: AbortSignal): Promise<void> {
  const target = { sessionID };
  await client.session.models({ sessionID }, { signal });
  await client.session.composerCatalog({ sessionID }, { signal });
  await client.session.contextUsage({ sessionID, refresh: true }, { signal });
  await client.session.usage({ sessionID }, { signal });
  await client.session.rename({ ...target, title: "Example" }, { signal });
  await client.session.pin({ ...target, pinned: true }, { signal });
  await client.session.configure({ ...target, effort: "high" }, { signal });
  await client.session.configure({ ...target, workMode: "execute" }, { signal });
  const fork = await client.session.fork({ ...target, beforeMessageId: "message" }, { signal });
  await client.session.editLatestPrompt({ ...target, id: "edit-id", sourceMessageId: "message",
    items: [{ type: "text", text: "Updated" }] }, { signal });
  await client.session.compact(target, { signal });
  const goal = await client.session.createGoal({ ...target, requestId: "goal-id", objective: "Finish" }, { signal });
  await client.session.goal({ sessionID }, { signal });
  await client.session.goalRequest({ sessionID, requestID: "goal-id" }, { signal });
  await client.session.updateGoal({ ...target, goalID: goal.id, requestId: "update-id",
    expectedRevision: goal.revision, objective: "Finish and verify" }, { signal });
  await client.session.applyGoalAction({ ...target, goalID: goal.id, requestId: "pause-id",
    expectedRevision: goal.revision, action: "pause" }, { signal });
  await client.session.listWorkflows({ sessionID }, { signal });
  await client.session.readWorkflow({ sessionID, jobID: "workflow-id" }, { signal });
  await client.session.cancelWorkflow({ ...target, jobID: "workflow-id" }, { signal });
  await client.session.archive({ ...target, sessionID: fork.id }, { signal });
  await client.session.delete({ ...target, sessionID: fork.id }, { signal });
  // @ts-expect-error ordinary configuration can only restore execution in a legacy plan session
  await client.session.configure({ ...target, workMode: "plan" }, { signal });
  // @ts-expect-error ordinary configuration cannot override arbitrary metadata
  await client.session.configure({ ...target, metadata: { arbitrary: true } }, { signal });
  // @ts-expect-error ordinary workspace settings cannot read arbitrary paths
  await client.session.composerCatalog({ cwd: "/unrelated" }, { signal });
}

export async function consumeReadImage(
  client: VykorClient, sessionID: string, messageID: string, partID: string, signal: AbortSignal,
): Promise<Blob> {
  const response: Response = await client.session.messagePartImage({ sessionID, messageID, partID }, { signal });
  return response.blob();
}

export function rejectApplicationApi(client: VykorClient): void {
  // @ts-expect-error product notes are private
  client.notes;
  // @ts-expect-error the resource is named schedule
  client.schedules;
  // @ts-expect-error terminal administration is private
  client.terminals;
  // @ts-expect-error desktop worktree cleanup is private
  client.sessions.clearWorktreeBinding;
  // @ts-expect-error application contexts are not an Agent prompt field
  const input: AdmitClientPromptInput = { items: [], pluginAppContexts: [] };
  void input;
}

export function rejectFileWrites(client: VykorClient): void {
  // @ts-expect-error workspace files are read-only
  client.files.write("session", "README.md", "changed");
  // @ts-expect-error workspace files are read-only
  client.files.delete("session", "README.md");
  // @ts-expect-error workspace files are read-only
  client.files.create("session", "new.txt");
  // @ts-expect-error the workspace root is chosen by the session
  client.files.list("session", { cwd: "/arbitrary-host-directory" });
}

export function rejectRemovedFlatApi(client: VykorClient): void {
  // @ts-expect-error removed flat compatibility API
  client.addMemory;
  // @ts-expect-error removed flat compatibility API
  client.admitPrompt;
  // @ts-expect-error removed flat compatibility API
  client.applySessionGoalAction;
  // @ts-expect-error removed flat compatibility API
  client.archiveProject;
  // @ts-expect-error removed flat compatibility API
  client.archiveSession;
  // @ts-expect-error removed flat compatibility API
  client.authLogin;
  // @ts-expect-error removed flat compatibility API
  client.authLogout;
  // @ts-expect-error removed flat compatibility API
  client.cancelJob;
  // @ts-expect-error removed flat compatibility API
  client.cancelQueuedPrompt;
  // @ts-expect-error removed flat compatibility API
  client.capabilities;
  // @ts-expect-error removed flat compatibility API
  client.closeTerminal;
  // @ts-expect-error removed flat compatibility API
  client.compactSession;
  // @ts-expect-error removed flat compatibility API
  client.connectCatalogProvider;
  // @ts-expect-error removed flat compatibility API
  client.createBackgroundShell;
  // @ts-expect-error removed flat compatibility API
  client.createCustomProvider;
  // @ts-expect-error removed flat compatibility API
  client.createScheduledTask;
  // @ts-expect-error removed flat compatibility API
  client.createSession;
  // @ts-expect-error removed flat compatibility API
  client.createSessionGoal;
  // @ts-expect-error removed flat compatibility API
  client.createTerminal;
  // @ts-expect-error removed flat compatibility API
  client.deleteAttachment;
  // @ts-expect-error removed flat compatibility API
  client.deleteSession;
  // @ts-expect-error removed flat compatibility API
  client.disablePlugin;
  // @ts-expect-error removed flat compatibility API
  client.disconnectCatalogProvider;
  // @ts-expect-error removed flat compatibility API
  client.downloadAttachment;
  // @ts-expect-error removed flat compatibility API
  client.editLatestPrompt;
  // @ts-expect-error removed flat compatibility API
  client.enablePlugin;
  // @ts-expect-error removed flat compatibility API
  client.exportSession;
  // @ts-expect-error removed flat compatibility API
  client.forkSession;
  // @ts-expect-error removed flat compatibility API
  client.gcAttachmentStorage;
  // @ts-expect-error removed flat compatibility API
  client.getAttachment;
  // @ts-expect-error removed flat compatibility API
  client.getAuthStatus;
  // @ts-expect-error removed flat compatibility API
  client.getChannelStatus;
  // @ts-expect-error removed flat compatibility API
  client.getContextPreview;
  // @ts-expect-error removed flat compatibility API
  client.getContextStatus;
  // @ts-expect-error removed flat compatibility API
  client.getContextUsage;
  // @ts-expect-error removed flat compatibility API
  client.getGitBranch;
  // @ts-expect-error removed flat compatibility API
  client.getGitDiff;
  // @ts-expect-error removed flat compatibility API
  client.getGitStatus;
  // @ts-expect-error removed flat compatibility API
  client.getMemory;
  // @ts-expect-error removed flat compatibility API
  client.getProfileStatus;
  // @ts-expect-error removed flat compatibility API
  client.getScheduledTask;
  // @ts-expect-error removed flat compatibility API
  client.getScheduledTaskStatus;
  // @ts-expect-error removed flat compatibility API
  client.getSession;
  // @ts-expect-error removed flat compatibility API
  client.getSessionGoal;
  // @ts-expect-error removed flat compatibility API
  client.getSessionMcp;
  // @ts-expect-error removed flat compatibility API
  client.getSessionState;
  // @ts-expect-error removed flat compatibility API
  client.getSessionUsage;
  // @ts-expect-error removed flat compatibility API
  client.getSettings;
  // @ts-expect-error removed flat compatibility API
  client.getTerminal;
  // @ts-expect-error removed flat compatibility API
  client.gitCommit;
  // @ts-expect-error removed flat compatibility API
  client.handleChannelMessage;
  // @ts-expect-error removed flat compatibility API
  client.health;
  // @ts-expect-error removed flat compatibility API
  client.initProfile;
  // @ts-expect-error removed flat compatibility API
  client.initProject;
  // @ts-expect-error removed flat compatibility API
  client.inspectProject;
  // @ts-expect-error removed flat compatibility API
  client.installLocalPlugin;
  // @ts-expect-error removed flat compatibility API
  client.installPluginArchive;
  // @ts-expect-error removed flat compatibility API
  client.installPluginGit;
  // @ts-expect-error removed flat compatibility API
  client.interruptSession;
  // @ts-expect-error removed flat compatibility API
  client.listAgentPersonas;
  // @ts-expect-error removed flat compatibility API
  client.listCommands;
  // @ts-expect-error removed flat compatibility API
  client.listContextPlugins;
  // @ts-expect-error removed flat compatibility API
  client.listEvents;
  // @ts-expect-error removed flat compatibility API
  client.listHooks;
  // @ts-expect-error removed flat compatibility API
  client.listJobs;
  // @ts-expect-error removed flat compatibility API
  client.listMemory;
  // @ts-expect-error removed flat compatibility API
  client.listMessageParts;
  // @ts-expect-error removed flat compatibility API
  client.listMessages;
  // @ts-expect-error removed flat compatibility API
  client.listModels;
  // @ts-expect-error removed flat compatibility API
  client.listOutputStyles;
  // @ts-expect-error removed flat compatibility API
  client.listPendingChannelDeliveries;
  // @ts-expect-error removed flat compatibility API
  client.listPermissions;
  // @ts-expect-error removed flat compatibility API
  client.listPlugins;
  // @ts-expect-error removed flat compatibility API
  client.listProjects;
  // @ts-expect-error removed flat compatibility API
  client.listProviders;
  // @ts-expect-error removed flat compatibility API
  client.listScheduledRuns;
  // @ts-expect-error removed flat compatibility API
  client.listScheduledTasks;
  // @ts-expect-error removed flat compatibility API
  client.listSessions;
  // @ts-expect-error removed flat compatibility API
  client.listSkills;
  // @ts-expect-error removed flat compatibility API
  client.listTerminals;
  // @ts-expect-error removed flat compatibility API
  client.patchSettings;
  // @ts-expect-error removed flat compatibility API
  client.previewPluginArchive;
  // @ts-expect-error removed flat compatibility API
  client.previewPluginGit;
  // @ts-expect-error removed flat compatibility API
  client.promoteQueuedPrompt;
  // @ts-expect-error removed flat compatibility API
  client.readJob;
  // @ts-expect-error removed flat compatibility API
  client.readTerminal;
  // @ts-expect-error removed flat compatibility API
  client.rebindProject;
  // @ts-expect-error removed flat compatibility API
  client.recordChannelDelivery;
  // @ts-expect-error removed flat compatibility API
  client.reloadPlugins;
  // @ts-expect-error removed flat compatibility API
  client.rememberSession;
  // @ts-expect-error removed flat compatibility API
  client.removeCustomProvider;
  // @ts-expect-error removed flat compatibility API
  client.removeMemory;
  // @ts-expect-error removed flat compatibility API
  client.removeScheduledTask;
  // @ts-expect-error removed flat compatibility API
  client.removeSkill;
  // @ts-expect-error removed flat compatibility API
  client.renameProject;
  // @ts-expect-error removed flat compatibility API
  client.repairAttachmentStorage;
  // @ts-expect-error removed flat compatibility API
  client.replyPermission;
  // @ts-expect-error removed flat compatibility API
  client.resizeTerminal;
  // @ts-expect-error removed flat compatibility API
  client.resumeInterruptedRun;
  // @ts-expect-error removed flat compatibility API
  client.rewindSession;
  // @ts-expect-error removed flat compatibility API
  client.scanAttachmentStorage;
  // @ts-expect-error removed flat compatibility API
  client.sendJob;
  // @ts-expect-error removed flat compatibility API
  client.setProjectDefaultShell;
  // @ts-expect-error removed flat compatibility API
  client.setProjectPinned;
  // @ts-expect-error removed flat compatibility API
  client.setScheduledRunUnread;
  // @ts-expect-error removed flat compatibility API
  client.signalTerminal;
  // @ts-expect-error removed flat compatibility API
  client.startDream;
  // @ts-expect-error removed flat compatibility API
  client.streamEvents;
  // @ts-expect-error removed flat compatibility API
  client.streamTerminalEvents;
  // @ts-expect-error removed flat compatibility API
  client.triggerScheduledTask;
  // @ts-expect-error removed flat compatibility API
  client.uninstallPlugin;
  // @ts-expect-error removed flat compatibility API
  client.updateCustomProvider;
  // @ts-expect-error removed flat compatibility API
  client.updateScheduledTask;
  // @ts-expect-error removed flat compatibility API
  client.updateSession;
  // @ts-expect-error removed flat compatibility API
  client.updateSessionGoal;
  // @ts-expect-error removed flat compatibility API
  client.uploadAttachment;
  // @ts-expect-error removed flat compatibility API
  client.waitJob;
  // @ts-expect-error removed flat compatibility API
  client.writeTerminal;
}
