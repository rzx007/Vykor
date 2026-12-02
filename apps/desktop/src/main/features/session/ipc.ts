import { stat } from "node:fs/promises"
import { isAbsolute } from "node:path"
import { mainDocumentOrigin } from "../../core/ipc/trusted-sender"
import { IpcChannels } from "../../../shared/ipc-channels"
import {
  isRetryableSessionConnectionError,
  type BindDesktopAgentSessionInput,
  type ReplyDesktopComputerPermissionInput,
  type SendDesktopPromptInput,
} from "../../../shared/session-types"
import type { IpcContribution } from "../../core/ipc/types"
import { assertComputerSender, computerPromptOwner } from "../computer/ipc"
import { desktopSessionService } from "./session-service"
import { desktopRendererSessionAccess } from "./renderer-session-access"

export const sessionIpcContribution: IpcContribution = {
  id: "session",
  register(ctx) {
    const claimSessionAccess = desktopRendererSessionAccess(ctx)
    return [
      {
        channel: IpcChannels.sessionConnect,
        handler: async (event) => {
          try {
            return (await claimSessionAccess(event)).connection
          } catch (error) {
            if (!isRetryableSessionConnectionError(error)) throw error
            return { retryableError: error.message }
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
          if (
            !Array.isArray(paths) ||
            paths.length > 400 ||
            !paths.every((path) => typeof path === "string" && isAbsolute(path))
          )
            throw new Error("项目目录必须使用本机绝对路径。")
          return Promise.all(
            paths.map((path) =>
              stat(path).then(
                (info) => info.isDirectory(),
                () => false
              )
            )
          )
        },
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
        handler: (_event, path) =>
          desktopSessionService.readLocalProjectDirectory(String(path ?? "")),
      },
      {
        channel: IpcChannels.sessionBindHost,
        handler: async (event, sessionId) => {
          if (!mainDocumentOrigin(ctx, event)) throw new Error("只有可信主窗口可以绑定主会话。")
          if (typeof sessionId !== "string") throw new Error("会话 ID 必须是文本。")
          const id = sessionId
          desktopSessionService.bindings.documentSignal(event.sender).throwIfAborted()
          await desktopSessionService.subscriptions.bindPrimary(event.sender, id, async () => {
            const access = await claimSessionAccess(event)
            const client = access.scopedClient
            return {
              client,
              access: {
                client: access.client,
                scopedSignal: access.signal,
                getMessagePart: (messageId, partId, signal) =>
                  client.sessions.getMessagePart(id, messageId, partId, { signal }),
              },
            }
          })
        },
      },
      {
        channel: IpcChannels.sessionBindHostAgent,
        handler: (event, input) => {
          if (!mainDocumentOrigin(ctx, event)) throw new Error("只有可信主窗口可以绑定子智能体。")
          return desktopSessionService.subscriptions.bindAgent(
            event.sender,
            input as BindDesktopAgentSessionInput,
            () => claimSessionAccess(event)
          )
        },
      },
      {
        channel: IpcChannels.sessionUnbindHostAgent,
        handler: (event, bindingId) => {
          if (!mainDocumentOrigin(ctx, event))
            throw new Error("只有可信主窗口可以解除子智能体绑定。")
          desktopSessionService.bindings.documentSignal(event.sender).throwIfAborted()
          if (typeof bindingId !== "string") throw new Error("绑定 ID 必须是文本。")
          desktopSessionService.subscriptions.closeAgentBinding(event.sender.id, bindingId)
        },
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
        handler: async (event, input) => {
          const prompt = input as SendDesktopPromptInput
          const unavailable = "当前会话的电脑操作暂不可用，请在宿主绑定核实后重试。"
          if (
            prompt.requireComputer !== true ||
            !mainDocumentOrigin(ctx, event) ||
            prompt.pluginAppContextIds?.length ||
            prompt.delivery === "steer" ||
            prompt.expectedActiveRunId !== undefined
          )
            throw new Error(unavailable)
          try {
            await desktopSessionService.subscriptions.waitForPendingHostBinding(
              event.sender.id,
              prompt.sessionId
            )
          } catch (error) {
            throw new Error(unavailable, { cause: error })
          }
          const owner = computerPromptOwner(ctx, event, prompt.sessionId)
          if (!owner) throw new Error(unavailable)
          if (prompt.attachments?.length) {
            const binding = desktopSessionService.bindings.getOwnerSessionToken(
              event.sender.id,
              prompt.sessionId
            )
            if (!binding) throw new Error(unavailable)
            const grant = await claimSessionAccess(event)
            const signal = AbortSignal.any([binding, grant.signal, owner.signal])
            await Promise.all(
              prompt.attachments.map(({ assetId }) =>
                grant.scopedClient.attachments.getScoped({ assetID: assetId }, { signal })
              )
            )
            signal.throwIfAborted()
          }
          return desktopSessionService.sendComputerPrompt(
            event.sender,
            prompt,
            owner.authorize,
            owner.signal,
            owner.interaction
          )
        },
      },
      {
        channel: IpcChannels.sessionCancelPendingComputerPrompt,
        handler: (event, sessionId) =>
          desktopSessionService.cancelPendingComputerPrompt(event.sender, String(sessionId ?? "")),
      },
      {
        channel: IpcChannels.sessionReplyComputerPermission,
        handler: (event, input) =>
          desktopSessionService.replyComputerPermission(
            input as ReplyDesktopComputerPermissionInput,
            event.sender,
            () => {
              assertComputerSender(ctx, event, event.senderFrame)
            }
          ),
      },
    ]
  },
}
