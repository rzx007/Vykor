import type { IpcMainInvokeEvent, WebContents } from "electron"
import { SessionAccessResource } from "@vykor/daemon-admin/workspace"
import { sessionAccessReauthorizeMessage, type DesktopSessionConnection } from "@shared/session-types"
import type { AppContext } from "../../core/app-context"
import { mainDocumentOrigin } from "../../core/ipc/trusted-sender"
import { isLoopbackDaemonUrl } from "../daemon-autostart/daemon-surface"
import { setRendererConnection } from "../plugin-apps/document-security"
import { VykorApiError, type HttpTransport } from "@rzx/client"
import type { DaemonConnectionService } from "./daemon-connection-service"

export function rendererSessionAccess(
  ctx: AppContext,
  connection: Pick<DaemonConnectionService, "onInvalidated">,
  getTransport: () => Promise<HttpTransport>
) {
  let document:
    | { owner: WebContents; release: () => void; result: Promise<DesktopSessionConnection> }
    | undefined
  connection.onInvalidated(() => document?.release())

  return (event: IpcMainInvokeEvent, renew: unknown): Promise<DesktopSessionConnection> => {
    const origin = mainDocumentOrigin(ctx, event)
    if (!origin) throw new Error("只有可信主窗口的顶层页面可以申领会话凭据。")
    const owner = event.sender
    if (document?.owner === owner && renew !== true) {
      const current = document
      if (renew !== false) return current.result
      return current.result.then(async credential => {
        try {
          const transport = await getTransport()
          await transport.requestResponse("/session-access", { signal: AbortSignal.timeout(5_000) })
        } catch (error) {
          if (!(error instanceof VykorApiError) || error.status !== 401) throw error
          current.release()
          throw new Error(sessionAccessReauthorizeMessage)
        }
        if (document !== current || mainDocumentOrigin(ctx, event) !== origin)
          throw new DOMException("This operation was aborted", "AbortError")
        return credential
      })
    }
    document?.release()
    let revoke: (() => void) | undefined
    const navigation = (details: { isMainFrame: boolean; isSameDocument: boolean }): void => {
      if (details.isMainFrame && !details.isSameDocument) release()
    }
    const release = (): void => {
      if (document?.release !== release) return
      document = undefined
      owner.off("did-start-navigation", navigation)
      owner.off("destroyed", release)
      setRendererConnection(owner, origin)
      revoke?.()
    }
    owner.on("did-start-navigation", navigation)
    owner.once("destroyed", release)
    const result = (async () => {
      const transport = await getTransport()
      if (document?.release !== release)
        throw new DOMException("This operation was aborted", "AbortError")
      if (!isLoopbackDaemonUrl(transport.baseUrl))
        throw new Error("Desktop 只向已核实的本机 daemon 申领普通凭据。")
      const resource = new SessionAccessResource(transport)
      const configured = process.env.VYKOR_DESKTOP_SESSION_PROJECTS
      const projectIds = configured
        ?.split(",")
        .map((id) => id.trim())
        .filter(Boolean)
      const grant = await resource.issue(
        {
          origin,
          ...(projectIds === undefined ? { allRegisteredProjects: true, includeUnassigned: true } : { projectIds }),
        },
        AbortSignal.timeout(15_000)
      )
      revoke = () => {
        void resource.revoke(grant.id, AbortSignal.timeout(5_000)).catch(() => undefined)
      }
      if (document?.release !== release || mainDocumentOrigin(ctx, event) !== origin) {
        revoke()
        throw new Error("主窗口页面已切换，请从当前页面重新连接。")
      }
      setRendererConnection(owner, origin, new URL(transport.baseUrl).origin)
      return { baseUrl: transport.baseUrl, token: grant.token, expiresAt: grant.expiresAt }
    })().catch((error) => {
      release()
      throw error
    })
    document = { owner, release, result }
    return result
  }
}
