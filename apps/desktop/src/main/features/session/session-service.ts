/**
 * 桌面主进程的会话入口（兼容门面）。
 *
 * 拆分后内部委派给：
 * 1. DaemonConnectionService：守护进程生命周期、连接与 Client 单例/刷新
 * 2. SessionSubscriptionService：会话订阅、快照与 SSE 增量推送
 * 3. SessionOperations：会话生命周期、Prompt、Permission、Goal 与项目操作
 */
import { app, BrowserWindow, dialog, type OpenDialogOptions, type WebContents } from "electron"
import { getDataRoot, getWorkspacesDir, getManagedWorkspaceRoots } from "@vykor/host-config/paths"

import type { HttpTransport, VykorClient } from "@rzx/client"
import { isHostPermissionRun, isOrdinaryPermissionRequest } from "@vykor/protocol"
import { saveDefaultModelOnce } from "../provider/provider-defaults-service"
import type {
  CheckoutDesktopProjectBranchInput,
  CreateDesktopProjectBranchInput,
  DesktopRuntimeBootstrap,
  DesktopSessionHostInfo,
  DesktopDaemonStatus,
  DesktopProject,
  DesktopProjectDetails,
  DesktopProjectDirectory,
  InterruptDesktopSessionInput,
  PinDesktopProjectInput,
  RenameDesktopProjectInput,
  ReplyDesktopPermissionInput,
  SetDefaultDesktopProjectShellInput,
  SendDesktopPromptInput,
  SetDefaultDesktopModelInput,
} from "../../../shared/session-types"
import { resolveDesktopAttachmentSupport } from "../../../shared/attachment-types"
import { IpcEvents } from "../../../shared/ipc-channels"
import { workspaceService } from "../workspace/workspace-service"
import { resolveDesktopRuntimeSnapshot } from "./runtime-selection"
import { DaemonConnectionService } from "./daemon-connection-service"
import { browserAgentService } from "../browser/browser-agent-service"
import { startBrowserBridge } from "../browser/browser-bridge"
import type { ComputerInteraction } from "../computer/interaction"
import { ComputerPromptNotSubmittedError } from "../computer/computer-bridge"
import type { DesktopComputerControl } from "../../../shared/computer-types"
import { SessionSubscriptionService } from "./session-subscription-service"
import { ScheduledActivitySubscriptionService } from "../activity/scheduled-activity-subscription-service"
import type { DesktopScheduledActivityUpdate } from "../../../shared/activity-types"
import {
  requireString,
  SessionOperations,
} from "./session-operations"

export type DesktopSessionConnection = Pick<
  DaemonConnectionService,
  | "getClient"
  | "getDaemonStatus"
  | "onInvalidated"
  | "refreshClient"
  | "restart"
  | "dispose"
  | "freezeForDataRootMigration"
> &
  Partial<
    Pick<
      DaemonConnectionService,
      | "getTransport"
      | "connectedStorePath"
      | "assertLocalDaemon"
      | "invalidateIfDaemonReplaced"
      | "getComputerBridge"
      | "revokeComputerRun"
      | "revokeComputerApp"
      | "replyComputerApproval"
      | "pauseComputer"
      | "resumeComputer"
      | "setComputerCapture"
      | "confirmComputerCleanup"
      | "disconnectComputer"
      | "closeComputerAdmission"
      | "invalidateComputerView"
      | "yieldComputerInputToBrowser"
    >
  >

export class DesktopSessionService {
  readonly connection: DesktopSessionConnection
  readonly subscriptions = new SessionSubscriptionService()
  readonly bindings = this.subscriptions.bindings
  readonly activitySubscriptions = new ScheduledActivitySubscriptionService(
    undefined,
    (ownerId, sessionIds) => this.bindings.closeDeletedSessions(ownerId, sessionIds)
  )
  readonly operations = new SessionOperations()
  private readonly pendingComputerPrompts = new Map<
    string,
    Set<{ stop: AbortController; view: AbortController; binding: AbortSignal }>
  >()

  constructor(connection?: DesktopSessionConnection) {
    this.connection =
      connection ??
      new DaemonConnectionService({
        onConnected: ({ url, token }) =>
          startBrowserBridge({
            baseUrl: url,
            token,
            releaseComputerInput: (sessionId) =>
              this.connection.yieldComputerInputToBrowser?.(sessionId),
            getOwnerSessionToken: (ownerId, sessionId) =>
              this.bindings.getOwnerSessionToken(ownerId, sessionId),
          }),
        onDaemonRestarted: (client) => this.notifyDaemonRestart(client),
      })
    this.connection.onInvalidated(() => this.subscriptions.clearAll())
  }

  sessionHostInfo(): DesktopSessionHostInfo {
    workspaceService.configureAllowedRoots({
      configDir: getDataRoot(),
      workspacesDir: getWorkspacesDir(),
    })
    let documentsDir = ""
    try {
      documentsDir = app.getPath("documents")
    } catch {
      /* The OS may have disconnected its redirected Documents folder. */
    }
    return {
      documentsDir,
      managedWorkspaceRoots: getManagedWorkspaceRoots(),
      outsideProjectWorkspaceRoot: getWorkspacesDir(),
      ...(process.env.VYKOR_DESKTOP_ATTACHMENTS === "0" ? { attachmentsDisabled: true } : {}),
    }
  }

  async bootstrap(connectedClient?: VykorClient): Promise<DesktopRuntimeBootstrap> {
    const client = connectedClient ?? (await this.agentClient())
    const [defaults, providers, capabilities] = await Promise.all([
      client.runtime.getDefaults(),
      client.runtime.listModels(),
      client.protocol.capabilities(),
    ])
    const models = providers.flatMap((provider) => provider.models)
    const runtimeSnapshot = resolveDesktopRuntimeSnapshot(models, {
      model: defaults.model,
      provider: defaults.provider,
    })
    const defaultModel = defaults.modelDisabled ? null : (runtimeSnapshot.defaultModel ?? null)
    const defaultProvider = runtimeSnapshot.defaultProvider
    const defaultPermissionMode = defaults.approvalMode

    return {
      connected: true,
      models: runtimeSnapshot.models,
      defaultModel,
      ...(defaultProvider ? { defaultProvider } : {}),
      defaultPermissionMode,
      attachments: resolveDesktopAttachmentSupport(capabilities, {
        isPackaged: app.isPackaged,
        forceDisable: process.env.VYKOR_DESKTOP_ATTACHMENTS === "0",
      }),
    }
  }

  getDaemonStatus(): DesktopDaemonStatus {
    return this.connection.getDaemonStatus()
  }

  async chooseProject(webContents: WebContents): Promise<DesktopProjectDirectory | null> {
    const owner = BrowserWindow.fromWebContents(webContents) ?? undefined
    const options: OpenDialogOptions = {
      title: "选择项目目录",
      properties: ["openDirectory", "createDirectory"],
    }
    const result = owner
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options)
    const path = result.filePaths[0]
    if (result.canceled || !path) return null
    return await this.readLocalProjectDirectory(path)
  }

  readLocalProjectDirectory(path: string): Promise<DesktopProjectDirectory> {
    return this.operations.readLocalProjectDirectory(path)
  }

  async inspectProject(inputPath: string): Promise<DesktopProjectDetails> {
    const client = await this.agentClient()
    return await this.operations.inspectProject(client, inputPath)
  }

  async readProjectGit(path: string): Promise<DesktopProjectDirectory> {
    const { projects } = await this.agentClient()
    return { path, ...await projects.gitState({ path }) }
  }

  async checkoutProjectBranch(
    input: CheckoutDesktopProjectBranchInput
  ): Promise<DesktopProjectDetails> {
    const client = await this.agentClient()
    return await this.operations.checkoutProjectBranch(client, input)
  }

  async createProjectBranch(
    input: CreateDesktopProjectBranchInput
  ): Promise<DesktopProjectDetails> {
    const client = await this.agentClient()
    return await this.operations.createProjectBranch(client, input)
  }

  async renameProject(input: RenameDesktopProjectInput): Promise<DesktopProject> {
    const client = await this.agentClient()
    return await this.operations.renameProject(client, input)
  }

  async setProjectPinned(input: PinDesktopProjectInput): Promise<DesktopProject> {
    const client = await this.agentClient()
    return await this.operations.setProjectPinned(client, input)
  }

  async setProjectDefaultShell(input: SetDefaultDesktopProjectShellInput): Promise<DesktopProject> {
    const client = await this.agentClient()
    return await this.operations.setProjectDefaultShell(client, input)
  }

  async removeProject(projectId: string): Promise<void> {
    const client = await this.agentClient()
    await this.operations.removeProject(client, projectId)
  }

  async rebindProject(
    webContents: WebContents,
    projectIdInput: string
  ): Promise<DesktopProject | null> {
    const owner = BrowserWindow.fromWebContents(webContents) ?? undefined
    const options: OpenDialogOptions = {
      title: "重新绑定项目目录",
      properties: ["openDirectory"],
    }
    const result = owner
      ? await dialog.showOpenDialog(owner, options)
      : await dialog.showOpenDialog(options)
    const path = result.filePaths[0]
    if (result.canceled || !path) return null
    const client = await this.agentClient()
    return client.projects.rebind({ projectId: requireString(projectIdInput, "Project ID"), path })
  }

  async openScheduledActivity(webContents: WebContents): Promise<DesktopScheduledActivityUpdate> {
    const document = this.bindings.documentSignal(webContents)
    const client = await this.agentClient()
    return this.activitySubscriptions.open(client, webContents, document)
  }

  closeSession(webContentsId: number): void {
    this.bindings.closeOwner(webContentsId)
  }

  async sendComputerPrompt(
    owner: WebContents,
    input: SendDesktopPromptInput,
    authorizeWindow: () => void,
    ownerSignal: AbortSignal,
    interaction?: ComputerInteraction
  ): Promise<void> {
    const sessionId = requireString(input?.sessionId, "会话 ID")
    if (
      input.delivery === "steer" ||
      input.expectedActiveRunId !== undefined ||
      input.pluginAppContextIds?.length
    )
      throw new Error("电脑操作需要从主聊天发起一条新的用户消息。")
    const binding = this.bindings.primarySession(owner.id)
    if (!binding || binding.sessionId !== sessionId) throw new Error("电脑操作的主聊天已失效。")
    const submission = {
      stop: new AbortController(),
      view: new AbortController(),
      binding: binding.signal,
    }
    const ordinarySignal = AbortSignal.any([ownerSignal, submission.stop.signal])
    const signal = AbortSignal.any([ordinarySignal, submission.view.signal, binding.signal])
    const authorize = () => {
      authorizeWindow()
      signal.throwIfAborted()
    }
    const pending = this.pendingComputerPrompts.get(sessionId) ?? new Set()
    pending.add(submission)
    this.pendingComputerPrompts.set(sessionId, pending)
    try {
      await this.operations.sendPrompt(
        {
          sessions: {
            admitPrompt: async (id, prompt) => {
              let privateSubmit = false
              try {
                authorize()
                const bridge = await this.connection.getComputerBridge?.(
                  authorize,
                  ownerSignal,
                  interaction
                )
                if (!bridge) throw new Error("当前后台不支持电脑操作。")
                authorize()
                privateSubmit = true
                return await bridge.submit(id, prompt, authorize, signal, ordinarySignal)
              } catch (error) {
                if (privateSubmit && !(error instanceof ComputerPromptNotSubmittedError))
                  throw error
                if (binding.signal.aborted)
                  throw new Error("电脑操作的主聊天已失效，请在连接恢复后重新发送。", {
                    cause: error,
                  })
                throw error
              }
            },
          },
        },
        input
      )
    } finally {
      pending.delete(submission)
      if (!pending.size) this.pendingComputerPrompts.delete(sessionId)
    }
  }

  revokeComputerApp(appId: string): void {
    this.connection.revokeComputerApp?.(appId)
  }

  revokeComputerRun(sessionId: string, runId: string): void {
    this.connection.revokeComputerRun?.(sessionId, runId)
  }

  invalidateComputerView(nextSessionId?: string): void {
    for (const [sessionId, pending] of this.pendingComputerPrompts) {
      if (sessionId !== nextSessionId)
        for (const submission of pending)
          submission.view.abort(new Error("电脑操作的主聊天已切换或隐藏。"))
    }
    this.connection.invalidateComputerView?.(nextSessionId)
  }

  pauseComputer(sessionId: string, runId: string): boolean {
    return this.connection.pauseComputer?.(sessionId, runId) ?? false
  }

  disconnectComputer(): Promise<boolean> {
    this.invalidateComputerView()
    return this.connection.disconnectComputer?.() ?? Promise.resolve(true)
  }

  closeComputerAdmission(): Promise<boolean> {
    const cleanup = this.connection.closeComputerAdmission?.()
    this.invalidateComputerView()
    return cleanup ?? this.disconnectComputer()
  }

  async controlComputer({ action, sessionId, runId }: DesktopComputerControl): Promise<boolean> {
    switch (action) {
      case "pause":
        return (
          this.pauseComputer(sessionId, runId) &&
          ((await this.connection.confirmComputerCleanup?.(sessionId, runId)) ?? true)
        )
      case "resume":
        return (await this.connection.resumeComputer?.(sessionId, runId)) ?? false
      case "disable_capture":
      case "enable_capture":
        return (
          (await this.connection.setComputerCapture?.(
            sessionId,
            runId,
            action === "enable_capture"
          )) ?? false
        )
      case "stop": {
        const stopped = this.interruptSession({ sessionId, expectedRunId: runId })
        const [, cleaned] = await Promise.all([
          stopped,
          this.connection.confirmComputerCleanup?.(sessionId, runId),
        ])
        return cleaned !== false
      }
    }
  }

  cancelPendingComputerPrompt(owner: WebContents, sessionIdInput: string): void {
    const sessionId = requireString(sessionIdInput, "会话 ID")
    const binding = this.bindings.getOwnerSessionToken(owner.id, sessionId)
    if (!binding) throw new Error("这次电脑操作已失效。")
    for (const pending of this.pendingComputerPrompts.get(sessionId) ?? []) {
      if (pending.binding === binding) pending.stop.abort(new Error("电脑操作已停止。"))
    }
  }

  async interruptSession(input: InterruptDesktopSessionInput): Promise<void> {
    const sessionId = requireString(input?.sessionId, "会话 ID")
    const runId =
      input.expectedRunId === undefined
        ? undefined
        : requireString(input.expectedRunId, "预期运行 ID")
    this.connection.revokeComputerRun?.(sessionId, runId)
    if (!runId) {
      for (const pending of this.pendingComputerPrompts.get(sessionId) ?? []) {
        pending.stop.abort(new Error("电脑操作已停止。"))
      }
    }
    const client = await this.agentClient()
    await this.operations.interruptSession(client, input)
  }

  async replyPermission(
    input: ReplyDesktopPermissionInput,
    owner: WebContents,
    authorizeComputer?: () => void
  ): Promise<void> {
    const id = requireString(input?.permissionId, "权限请求 ID")
    const binding = this.bindings.primarySession(owner.id)
    const permission = this.bindings.getOwnerPermission(owner.id, id)
    if (
      !binding ||
      !permission ||
      permission.sessionId !== input.sessionId ||
      binding.sessionId !== input.sessionId ||
      permission.status !== "pending"
    )
      throw new Error("这项审批已失效。")
    const assertCurrent = () => {
      const current = this.bindings.getOwnerPermission(owner.id, id)
      if (isOrdinaryPermissionRequest(permission) && input.decision !== "session") {
        const run =
          permission.runId && binding.state.buckets[binding.sessionId]?.runs[permission.runId]
        if (
          !run ||
          run.sessionId !== binding.sessionId ||
          run.status !== "running" ||
          !isHostPermissionRun(run)
        )
          throw new Error("这项审批已失效。")
      }
      if (
        binding.signal.aborted ||
        this.bindings.primarySession(owner.id) !== binding ||
        current?.status !== "pending" ||
        current.runId !== permission.runId ||
        current.toolName !== permission.toolName ||
        current.updatedAt !== permission.updatedAt
      )
        throw new Error("这项审批已失效。")
    }
    assertCurrent()
    if (permission.payload.computerApproval === true) {
      if (
        !authorizeComputer ||
        !this.connection.replyComputerApproval ||
        permission.status !== "pending"
      )
        throw new Error("这次电脑操作的审批已失效。")
      if (
        (input.status !== "approved" && input.status !== "denied") ||
        (input.decision !== undefined && input.decision !== "once") ||
        input.answer !== undefined
      ) {
        throw new Error("电脑操作仅接受本次批准或拒绝。")
      }
      authorizeComputer()
      await this.connection.replyComputerApproval(permission.sessionId, id, input.status)
      return
    }
    const client = await this.agentClient()
    assertCurrent()
    if (client !== binding.client) throw new Error("这项审批已失效。")
    await this.operations.replyPermission(client, input, binding.signal)
  }

  async setDefaultModel(input: SetDefaultDesktopModelInput): Promise<DesktopRuntimeBootstrap> {
    const client = await this.agentClient()
    await saveDefaultModelOnce(client.providers, input)
    try {
      return await this.bootstrap(client)
    } catch (error) {
      throw new Error("默认模型已保存，但读取模型列表失败。", { cause: error })
    }
  }

  async dispose(): Promise<void> {
    this.subscriptions.clearAll()
    this.activitySubscriptions.clearAll()
    await this.connection.dispose()
    await browserAgentService.dispose()
  }

  daemonTransport(client?: VykorClient): Promise<HttpTransport> {
    return (
      this.connection.getTransport?.(client) ??
      Promise.reject(new Error("此连接未提供桌面管理功能。"))
    )
  }

  onDaemonInvalidated(listener: () => void): () => void {
    return this.connection.onInvalidated(listener)
  }

  assertLocalDaemon(client: VykorClient): void {
    if (!this.connection.assertLocalDaemon) throw new Error("需要已登记的本机后台服务。")
    this.connection.assertLocalDaemon(client)
  }

  async refreshAgentClient(): Promise<VykorClient> {
    this.subscriptions.clearAll()
    const client = await this.connection.refreshClient()
    await this.activitySubscriptions.replaceClient(client)
    return client
  }

  async refreshDaemonTransport(): Promise<HttpTransport> {
    return this.daemonTransport(await this.refreshAgentClient())
  }

  async restartDaemon(options: { stopActive?: boolean } = {}): Promise<void> {
    const client = await this.connection.restart(options)
    await this.notifyDaemonRestart(client)
  }

  private async notifyDaemonRestart(client: VykorClient): Promise<void> {
    const activity = this.activitySubscriptions.replaceClient(client)
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.webContents.isDestroyed())
        window.webContents.send(IpcEvents.sessionDaemonRestarted)
    }
    await activity
  }

  agentClient(): Promise<VykorClient> {
    return this.connection.getClient()
  }
}

export const desktopSessionService = new DesktopSessionService()
