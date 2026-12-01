import { requireDesktopPluginAppService } from "../plugin-apps/service-runtime"
import { stat } from "node:fs/promises"
import { isAbsolute } from "node:path"
import { VykorApiError } from "@rzx/client"
import { mainDocumentOrigin } from "../../core/ipc/trusted-sender"
import { IpcChannels } from "../../../shared/ipc-channels"
import type {
  CheckoutDesktopProjectBranchInput,
  CloseDesktopAuxSessionInput,
  DesktopSessionResyncRequest,
  DesktopSessionUpdateAck,
  CreateDesktopProjectBranchInput,
  CreateDesktopSessionInput,
  EditLatestDesktopPromptInput,
  ForkDesktopSessionInput,
  InterruptDesktopSessionInput,
  PromoteDesktopQueuedPromptInput,
  CancelDesktopQueuedPromptInput,
  OpenDesktopAuxSessionInput,
  PinDesktopSessionInput,
  PinDesktopProjectInput,
  RenameDesktopProjectInput,
  RenameDesktopSessionInput,
  ReplyDesktopPermissionInput,
  SetDefaultDesktopProjectShellInput,
  SendDesktopPromptInput,
  SetDefaultDesktopModelInput,
  SetDefaultDesktopPermissionModeInput,
  UpdateDesktopSessionModelInput,
  UpdateDesktopSessionPermissionModeInput,
  UpdateDesktopSessionEffortInput,
  UpdateDesktopSessionPluginSelectionInput,
  GetDesktopContextUsageInput,
} from "../../../shared/session-types"
import type { IpcContribution } from "../../core/ipc/types"
import { assertComputerSender, computerPromptOwner } from "../computer/ipc"
import { desktopSessionService } from "./session-service"
import { desktopRendererSessionAccess } from "./renderer-session-access"
import { readLegacyRendererStorage } from "../business-data/legacy-renderer-storage"

export const sessionIpcContribution: IpcContribution = {
  id: "session",
  register(ctx) {
    // Includes local context preparation, before sendPrompt reaches daemon admission.
    const claimSessionAccess = desktopRendererSessionAccess(ctx)
    let temporarySessions = new WeakMap<AbortSignal, Set<string>>()
    desktopSessionService.connection.onInvalidated(() => { temporarySessions = new WeakMap() })
    const promptSubmissions = new Map<string, Set<Promise<void>>>()
    return [
      {
        channel: IpcChannels.sessionAgentActivity,
        handler: (event, input) => desktopSessionService.readAgentActivity(
          event.sender, input as import("../../../shared/session-types").ReadDesktopAgentActivityInput
        ),
      },
      {
        channel: IpcChannels.workflowRead,
        handler: (event, input) =>
          desktopSessionService.readWorkflows(
            event.sender,
            input as import("../../../shared/workflow-types").DesktopWorkflowInput
          ),
      },
      {
        channel: IpcChannels.workflowCancel,
        handler: (event, input) =>
          desktopSessionService.cancelWorkflow(
            event.sender,
            input as import("../../../shared/workflow-types").DesktopWorkflowCancelInput
          ),
      },
      {
        channel: IpcChannels.activityOpen,
        handler: (event) => desktopSessionService.openActivity(event.sender),
      },
      {
        channel: IpcChannels.sessionBootstrap,
        handler: () => desktopSessionService.bootstrap(),
      },
      {
        channel: IpcChannels.sessionReadAccess,
        handler: async (event, renew) => {
          try {
            return (await claimSessionAccess(event, renew)).credential
          } catch (error) {
            if (renew !== true || !(error instanceof TypeError ||
              (error instanceof VykorApiError && error.status === 401))) throw error
            // An external daemon restart can leave Main's native connection stale.
            // Discovery verifies the new instance before it can issue a new grant.
            await desktopSessionService.connection.refreshClient()
            return (await claimSessionAccess(event, true)).credential
          }
        },
      },
      {
        channel: IpcChannels.sessionHostInfo,
        handler: () => desktopSessionService.sessionHostInfo(),
      },
      {
        channel: IpcChannels.sessionLocalProjectAvailability,
        handler: (_event, paths) => {
          if (!Array.isArray(paths) || paths.length > 400 ||
            !paths.every(path => typeof path === "string" && isAbsolute(path)))
            throw new Error("项目目录必须使用本机绝对路径。")
          return Promise.all(paths.map(path => stat(path).then(info => info.isDirectory(), () => false)))
        },
      },
      {
        channel: IpcChannels.sessionLegacyRendererStorage,
        handler: () => readLegacyRendererStorage(ctx.paths),
      },
      {
        channel: IpcChannels.sessionDaemonStatus,
        handler: () => desktopSessionService.getDaemonStatus(),
      },
      {
        channel: IpcChannels.sessionChooseProject,
        handler: (event) => desktopSessionService.chooseProject(event.sender),
      },
      {
        channel: IpcChannels.sessionReadLocalProjectDirectory,
        handler: (_event, path) => desktopSessionService.readLocalProjectDirectory(String(path ?? "")),
      },
      {
        channel: IpcChannels.sessionInspectProject,
        handler: (_event, path) => desktopSessionService.inspectProject(String(path ?? "")),
      },
      {
        channel: IpcChannels.sessionListCommands,
        handler: (_event, cwd) => desktopSessionService.listCommands(String(cwd ?? "")),
      },
      {
        channel: IpcChannels.sessionGetComposerCatalog,
        handler: (_event, cwd, sessionId) =>
          desktopSessionService.getComposerCatalog(String(cwd ?? ""), typeof sessionId === "string" ? sessionId : undefined),
      },
      {
        channel: IpcChannels.sessionCompact,
        handler: (_event, input) =>
          desktopSessionService.compactSession(
            input as import("../../../shared/session-types").CompactDesktopSessionInput
          ),
      },
      {
        channel: IpcChannels.sessionGoalGet,
        handler: (_event, input) =>
          desktopSessionService.getGoal(
            input as import("../../../shared/session-types").GetDesktopSessionGoalInput
          ),
      },
      {
        channel: IpcChannels.sessionMessagePartGet,
        handler: (event, input) =>
          desktopSessionService.getMessagePart(
            input as import("../../../shared/session-types").GetDesktopMessagePartInput,
            event.sender
          ),
      },
      {
        channel: IpcChannels.sessionToolImagePreview,
        handler: (_event, input) =>
          desktopSessionService.readToolImagePreview(
            input as import("../../../shared/session-types").GetDesktopMessagePartInput
          ),
      },
      {
        channel: IpcChannels.sessionGoalCreate,
        handler: (_event, input) =>
          desktopSessionService.createGoal(
            input as import("../../../shared/session-types").CreateDesktopSessionGoalInput
          ),
      },
      {
        channel: IpcChannels.sessionGoalUpdate,
        handler: (_event, input) =>
          desktopSessionService.updateGoal(
            input as import("../../../shared/session-types").UpdateDesktopSessionGoalInput
          ),
      },
      {
        channel: IpcChannels.sessionGoalAction,
        handler: async (_event, value) => {
          const input = value as import("../../../shared/session-types").DesktopSessionGoalActionInput
          if (input.action === "resume") {
            while (promptSubmissions.has(input.sessionId)) {
              await Promise.all(promptSubmissions.get(input.sessionId)!)
            }
          }
          return desktopSessionService.goalAction(input)
        },
      },
      {
        channel: IpcChannels.projectRename,
        handler: (_event, input) =>
          desktopSessionService.renameProject(input as RenameDesktopProjectInput),
      },
      {
        channel: IpcChannels.projectSetPinned,
        handler: (_event, input) =>
          desktopSessionService.setProjectPinned(input as PinDesktopProjectInput),
      },
      {
        channel: IpcChannels.projectSetDefaultShell,
        handler: (_event, input) =>
          desktopSessionService.setProjectDefaultShell(input as SetDefaultDesktopProjectShellInput),
      },
      {
        channel: IpcChannels.projectRemove,
        handler: (_event, path) => desktopSessionService.removeProject(String(path ?? "")),
      },
      {
        channel: IpcChannels.projectRebind,
        handler: (event, projectId) =>
          desktopSessionService.rebindProject(event.sender, String(projectId ?? "")),
      },
      {
        channel: IpcChannels.projectCheckoutBranch,
        handler: (_event, input) =>
          desktopSessionService.checkoutProjectBranch(input as CheckoutDesktopProjectBranchInput),
      },
      {
        channel: IpcChannels.projectCreateBranch,
        handler: (_event, input) =>
          desktopSessionService.createProjectBranch(input as CreateDesktopProjectBranchInput),
      },
      {
        channel: IpcChannels.sessionCreate,
        handler: async (event, input) => {
          const document = desktopSessionService.bindings.documentSignal(event.sender)
          document.throwIfAborted()
          const ownedSessions = temporarySessions
          const session = await desktopSessionService.createSession(input as CreateDesktopSessionInput)
          if (session.storage === "memory" && !document.aborted && ownedSessions === temporarySessions) {
            const owned = ownedSessions.get(document) ?? new Set<string>()
            owned.add(session.id)
            ownedSessions.set(document, owned)
          }
          return session
        },
      },
      {
        channel: IpcChannels.sessionBindHost,
        handler: async (event, sessionId) => {
          if (!mainDocumentOrigin(ctx, event)) throw new Error("只有可信主窗口可以绑定主会话。")
          if (typeof sessionId !== "string") throw new Error("会话 ID 必须是文本。")
          const id = sessionId
          desktopSessionService.bindings.documentSignal(event.sender).throwIfAborted()
          await desktopSessionService.subscriptions.bindPrimary(event.sender, id, async () => {
            const access = await claimSessionAccess(event, undefined)
            const client = access.scopedClient
            return { client, access: {
              client: access.client,
              scopedSignal: access.signal,
              getMessagePart: (messageId, partId, signal) =>
                client.sessions.getMessagePart(id, messageId, partId, { signal }),
            } }
          })
        },
      },
      {
        channel: IpcChannels.sessionOpenTemporary,
        handler: async (event, sessionId) => {
          if (!mainDocumentOrigin(ctx, event)) throw new Error("只有可信主窗口可以打开临时会话。")
          const document = desktopSessionService.bindings.documentSignal(event.sender)
          document.throwIfAborted()
          if (typeof sessionId !== "string" || !temporarySessions.get(document)?.has(sessionId))
            throw new Error("当前页面没有此临时会话的访问权。")
          return desktopSessionService.openOwnedTemporarySession(event.sender, sessionId)
        },
      },
      {
        channel: IpcChannels.sessionAuxOpen,
        handler: (event, input) =>
          desktopSessionService.openAuxSession(event.sender, input as OpenDesktopAuxSessionInput),
      },
      {
        channel: IpcChannels.sessionAuxClose,
        handler: (event, input) =>
          desktopSessionService.closeAuxSession(
            event.sender.id,
            input as CloseDesktopAuxSessionInput
          ),
      },
      {
        channel: IpcChannels.sessionUpdateAck,
        handler: (event, ack) =>
          desktopSessionService.acknowledgeSessionUpdate(
            event.sender.id,
            ack as DesktopSessionUpdateAck
          ),
      },
      {
        channel: IpcChannels.sessionUpdateResync,
        handler: (event, request) =>
          desktopSessionService.requestSessionUpdateResync(
            event.sender.id,
            request as DesktopSessionResyncRequest
          ),
      },
      {
        channel: IpcChannels.sessionFork,
        handler: (_event, input) =>
          desktopSessionService.forkSession(input as ForkDesktopSessionInput),
      },
      {
        channel: IpcChannels.sessionUnbindHost,
        handler: (event) => {
          if (!mainDocumentOrigin(ctx, event)) throw new Error("只有可信主窗口可以解除主会话绑定。")
          desktopSessionService.bindings.documentSignal(event.sender).throwIfAborted()
          desktopSessionService.closeSession(event.sender.id)
        },
      },
      {
        channel: IpcChannels.sessionSendPrompt,
        handler: (event, input) => {
          const prompt = input as SendDesktopPromptInput
          const submitting = (async () => {
            const appContexts = prompt.pluginAppContextIds
            const unavailable = "当前会话的电脑操作暂不可用，请在宿主绑定核实后重试。"
            if (prompt.requireComputer === true && mainDocumentOrigin(ctx, event)) {
              try {
                await desktopSessionService.subscriptions.waitForPendingHostBinding(event.sender.id, prompt.sessionId)
              } catch (error) {
                throw new Error(unavailable, { cause: error })
              }
            }
            const owner = !appContexts?.length && prompt.delivery !== "steer" && prompt.expectedActiveRunId === undefined &&
              computerPromptOwner(ctx, event, prompt.sessionId)
            if (owner)
              return desktopSessionService.sendComputerPrompt(event.sender, prompt, owner.authorize, owner.signal, owner.interaction)
            if (prompt.requireComputer === true)
              throw new Error(unavailable)
            if (!appContexts?.length) return desktopSessionService.sendPrompt(prompt)
            const apps = requireDesktopPluginAppService()
            if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame || !apps.isOwner(event.sender.id)) throw new Error("plugin_app_owner_unavailable")
            const contexts = await apps.composerContext(event.sender.id, prompt.sessionId, appContexts)
            return desktopSessionService.sendPrompt(prompt, contexts)
          })()
          const pending = promptSubmissions.get(prompt.sessionId) ?? new Set<Promise<void>>()
          pending.add(submitting)
          promptSubmissions.set(prompt.sessionId, pending)
          void submitting.finally(() => {
            pending.delete(submitting)
            if (!pending.size) promptSubmissions.delete(prompt.sessionId)
          }).catch(() => {})
          return submitting
        },
      },
      {
        channel: IpcChannels.sessionCheckPromptAccepted,
        handler: (_event, input) =>
          desktopSessionService.checkPromptAccepted(
            input as { sessionId: string; inputId: string }
          ),
      },
      {
        channel: IpcChannels.sessionEditLatestPrompt,
        handler: (_event, input) =>
          desktopSessionService.editLatestPrompt(input as EditLatestDesktopPromptInput),
      },
      {
        channel: IpcChannels.sessionPromoteQueuedPrompt,
        handler: (_event, input) =>
          desktopSessionService.promoteQueuedPrompt(input as PromoteDesktopQueuedPromptInput),
      },
      {
        channel: IpcChannels.sessionCancelQueuedPrompt,
        handler: (_event, input) =>
          desktopSessionService.cancelQueuedPrompt(input as CancelDesktopQueuedPromptInput),
      },
      {
        channel: IpcChannels.sessionInterrupt,
        handler: (_event, input) =>
          desktopSessionService.interruptSession(input as InterruptDesktopSessionInput),
      },
      {
        channel: IpcChannels.sessionReplyPermission,
        handler: (event, input) =>
          desktopSessionService.replyPermission(input as ReplyDesktopPermissionInput, event.sender, () => {
            assertComputerSender(ctx, event, event.senderFrame)
          }),
      },
      {
        channel: IpcChannels.sessionSetDefaultModel,
        handler: (_event, input) =>
          desktopSessionService.setDefaultModel(input as SetDefaultDesktopModelInput),
      },
      {
        channel: IpcChannels.sessionSetDefaultPermissionMode,
        handler: (_event, input) =>
          desktopSessionService.setDefaultPermissionMode(
            input as SetDefaultDesktopPermissionModeInput
          ),
      },
      {
        channel: IpcChannels.sessionUpdateModel,
        handler: (_event, input) =>
          desktopSessionService.updateSessionModel(input as UpdateDesktopSessionModelInput),
      },
      {
        channel: IpcChannels.sessionUpdatePermissionMode,
        handler: (_event, input) =>
          desktopSessionService.updateSessionPermissionMode(
            input as UpdateDesktopSessionPermissionModeInput
          ),
      },
      {
        channel: IpcChannels.sessionUpdateEffort,
        handler: (_event, input) =>
          desktopSessionService.updateSessionEffort(input as UpdateDesktopSessionEffortInput),
      },
      {
        channel: IpcChannels.sessionUpdatePluginSelection,
        handler: (_event, input) =>
          desktopSessionService.updateSessionPluginSelection(
            input as UpdateDesktopSessionPluginSelectionInput
          ),
      },
      {
        channel: IpcChannels.sessionGetContextUsage,
        handler: (_event, input) =>
          desktopSessionService.getContextUsage(input as GetDesktopContextUsageInput),
      },
      {
        channel: IpcChannels.sessionRename,
        handler: (_event, input) =>
          desktopSessionService.renameSession(input as RenameDesktopSessionInput),
      },
      {
        channel: IpcChannels.sessionSetPinned,
        handler: (_event, input) =>
          desktopSessionService.setSessionPinned(input as PinDesktopSessionInput),
      },
      {
        channel: IpcChannels.sessionArchive,
        handler: (event, sessionId) =>
          desktopSessionService.archiveSession(event.sender.id, String(sessionId ?? "")),
      },
      {
        channel: IpcChannels.sessionDelete,
        handler: (event, sessionId) =>
          desktopSessionService.deleteSession(event.sender.id, String(sessionId ?? "")),
      },
    ]
  },
}
