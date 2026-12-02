import { randomUUID } from "node:crypto"
import { IpcChannels } from "../../../shared/ipc-channels"
import type { IpcContribution } from "../../core/ipc/types"
import { mainDocumentOrigin } from "../../core/ipc/trusted-sender"
import { desktopRendererSessionAccess } from "../session/renderer-session-access"
import { desktopSessionService } from "../session/session-service"
import type { DesktopPluginAppsAPI } from "../../../shared/plugin-app-types"
import { requireDesktopPluginAppService } from "./service-runtime"
import { PluginAppBusyError } from "./plugin-app-service"
export function createPluginAppsIpcContribution(
  getService = requireDesktopPluginAppService
): IpcContribution {
  return {
    id: "plugin-apps",
    register: (ctx) => [
      {
        channel: IpcChannels.pluginAppsPreparePromptContexts,
        async handler(event, value) {
          const origin = mainDocumentOrigin(ctx, event)
          if (!origin) throw new Error("plugin_app_owner_unavailable")
          const { sessionID, libraryID, inputID, contextIDs } = value as Parameters<
            DesktopPluginAppsAPI["preparePromptContexts"]
          >[0]
          const apps = getService()
          const binding = desktopSessionService.bindings.getOwnerSessionToken(
            event.sender.id,
            sessionID
          )
          if (!binding || !apps.isOwner(event.sender.id))
            throw new Error("plugin_app_context_expired")
          const captured = apps.captureComposerContext(event.sender.id, sessionID, contextIDs)
          const grant = await desktopRendererSessionAccess(ctx)(event)
          const signal = AbortSignal.any([grant.signal, binding, captured.signal])
          const transport = await desktopSessionService.daemonTransport(grant.client)
          signal.throwIfAborted()
          const captureID = randomUUID()
          const path = `/sessions/${encodeURIComponent(sessionID)}/host-prompt-context`
          const identity = {
            libraryID,
            inputID,
            origin,
            rendererToken: grant.credential.token,
            captureID,
          }
          const headers = { "content-type": "application/json" }
          let confirmed = false
          let cleanup: Promise<void> | undefined
          let timer: ReturnType<typeof setTimeout>
          const forget = () => {
            clearTimeout(timer)
            signal.removeEventListener("abort", onRevoke)
            unregister()
          }
          const revoke = (): Promise<void> => {
            if (confirmed) return Promise.resolve()
            return (cleanup ??= transport
              .requestResponse(path, {
                method: "DELETE",
                headers,
                body: JSON.stringify(identity),
                signal: AbortSignal.timeout(5_000),
              })
              .then((response) => {
                if (response.status !== 204) throw new Error("daemon 未确认撤销插件上下文。")
                confirmed = true
                forget()
              })
              .finally(() => {
                cleanup = undefined
              }))
          }
          const unregister = captured.registerRevocation(revoke)
          const onRevoke = () => {
            void revoke().catch(() => undefined)
          }
          signal.addEventListener("abort", onRevoke, { once: true })
          timer = setTimeout(forget, 25_000).unref()
          try {
            await transport.requestResponse(path, {
              method: "POST",
              signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
              headers,
              body: JSON.stringify({ ...identity, contexts: captured.contexts }),
            })
            signal.throwIfAborted()
            apps.captureComposerContext(event.sender.id, sessionID, contextIDs)
            clearTimeout(timer)
            timer = setTimeout(forget, 15_000).unref()
            return captureID
          } catch (error) {
            try {
              await revoke()
            } catch (cause) {
              throw new Error("插件上下文撤销结果待核对。", { cause })
            }
            throw error
          }
        },
      },
      ...(
        [
          ["prepareMessage", IpcChannels.pluginAppsPrepareMessage],
          ["submitMessage", IpcChannels.pluginAppsSubmitMessage],
          ["getMessageSubmission", IpcChannels.pluginAppsGetMessageSubmission],
          ["cancelMessage", IpcChannels.pluginAppsCancelMessage],
          ["updateModelContext", IpcChannels.pluginAppsUpdateModelContext],
          ["catalog", IpcChannels.pluginAppsCatalog],
          ["open", IpcChannels.pluginAppsOpen],
          ["mount", IpcChannels.pluginAppsMount],
          ["openToolResult", IpcChannels.pluginAppsOpenToolResult],
          ["refresh", IpcChannels.pluginAppsRefresh],
          ["prepareTool", IpcChannels.pluginAppsPrepareTool],
          ["invokeTool", IpcChannels.pluginAppsInvokeTool],
          ["getAction", IpcChannels.pluginAppsGetAction],
          ["cancelTool", IpcChannels.pluginAppsCancelTool],
          ["readResource", IpcChannels.pluginAppsReadResource],
          ["listResources", IpcChannels.pluginAppsListResources],
          ["listResourceTemplates", IpcChannels.pluginAppsListResourceTemplates],
          ["close", IpcChannels.pluginAppsClose],
          ["rejectMenuOpen", IpcChannels.pluginAppsRejectMenuOpen],
          ["release", IpcChannels.pluginAppsRelease],
        ] as const
      ).map(([method, channel]) => ({
        channel,
        handler: (event, value) => {
          const service = getService()
          if (
            event.sender.isDestroyed() ||
            !event.senderFrame ||
            event.senderFrame !== event.sender.mainFrame ||
            !service.isOwner(event.sender.id)
          )
            throw new Error("plugin_app_owner_unavailable")
          const result = service[method](event.sender.id, value)
          if (method !== "invokeTool") return result
          // Electron discards Error fields. Carry only this Main-owned, verified rejection as data.
          return Promise.resolve(result).catch((error) => {
            if (error instanceof PluginAppBusyError)
              return { code: "plugin_app_busy", notAccepted: true, requestId: error.requestId }
            throw error
          })
        },
      })),
    ],
  }
}
export const pluginAppsIpcContribution = createPluginAppsIpcContribution()
