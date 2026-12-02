import type { IpcMainInvokeEvent, WebContents } from "electron"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { SESSION_WRITE_OPERATIONS } from "@vykor/protocol"
import {
  sessionAccessReauthorizeMessage,
  type DesktopSessionConnection,
} from "@shared/session-types"
import type { AppContext } from "../../core/app-context"
import { mainDocumentOrigin } from "../../core/ipc/trusted-sender"
import { isLoopbackDaemonUrl } from "../daemon-autostart/daemon-surface"
import { setRendererConnection } from "../plugin-apps/document-security"
import { SessionAccessResource, VykorApiError, VykorClient, type HttpTransport } from "@rzx/client"
import type { DaemonConnectionService } from "./daemon-connection-service"
import { desktopSessionService } from "./session-service"

interface RendererSessionGrant {
  credential: DesktopSessionConnection
  client: VykorClient
  scopedClient: VykorClient
  signal: AbortSignal
}

async function closeClient(resource: SessionAccessResource, id: string): Promise<void> {
  try {
    await resource.closeClient({ id }, { signal: AbortSignal.timeout(5_000) })
  } catch {
    await delay(250, undefined, { ref: false })
    await resource.closeClient({ id }, { signal: AbortSignal.timeout(5_000) })
  }
}

export function rendererSessionAccess(
  ctx: AppContext,
  connection: Pick<DaemonConnectionService, "getClient" | "onInvalidated">,
  getTransport: (client: VykorClient) => Promise<HttpTransport>,
  documentSignal: (owner: WebContents) => AbortSignal,
  observeNativeRevocations?: (owner: WebContents, client: VykorClient, document: AbortSignal) => void
) {
  const grants = new Map<
    WebContents,
    {
      release: () => void
      result: Promise<RendererSessionGrant>
      signal: AbortSignal
      pending: boolean
    }
  >()
  const documents = new WeakMap<AbortSignal, { id: string; resource?: SessionAccessResource }>()
  connection.onInvalidated(() => {
    for (const grant of grants.values()) grant.release()
  })

  return (
    event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">,
    renew?: unknown
  ): Promise<RendererSessionGrant> => {
    const origin = mainDocumentOrigin(ctx, event)
    if (!origin) throw new Error("只有可信主窗口的顶层页面可以申领会话凭据。")
    const owner = event.sender
    const document = documentSignal(owner)
    document.throwIfAborted()
    let desktopDocument = documents.get(document)
    if (!desktopDocument) {
      const entry = { id: randomUUID(), resource: undefined as SessionAccessResource | undefined }
      documents.set(document, entry)
      document.addEventListener(
        "abort",
        () => {
          if (entry.resource)
            void closeClient(entry.resource, entry.id).catch((error) =>
              console.warn("未能确认原桌面文档的临时会话已清理。", error)
            )
        },
        { once: true }
      )
      desktopDocument = entry
    }
    const currentDocument = desktopDocument
    const current = grants.get(owner)
    if (current && (renew !== true || current.pending)) {
      if (renew !== false) return current.result
      return current.result.then(async (grant) => {
        try {
          const transport = await getTransport(grant.client)
          await new SessionAccessResource(transport).check({ signal: AbortSignal.timeout(5_000) })
        } catch (error) {
          if (!(error instanceof VykorApiError) || error.status !== 401) throw error
          current.release()
          throw new Error(sessionAccessReauthorizeMessage)
        }
        if (grants.get(owner) !== current || mainDocumentOrigin(ctx, event) !== origin)
          throw new DOMException("This operation was aborted", "AbortError")
        return grant
      })
    }
    let previous = current
    const lifetime = new AbortController()
    let released = false
    let revoke: (() => void) | undefined
    let expiration: ReturnType<typeof setTimeout> | undefined
    const dispose = (releasePrevious: boolean): void => {
      if (released) return
      released = true
      if (grants.get(owner)?.release === release) {
        grants.delete(owner)
        setRendererConnection(owner, origin)
      }
      lifetime.abort()
      clearTimeout(expiration)
      document.removeEventListener("abort", release)
      revoke?.()
      const prior = previous
      previous = undefined
      if (releasePrevious) prior?.release()
    }
    const release = () => dispose(true)
    document.addEventListener("abort", release, { once: true })
    const result = (async () => {
      const client = await connection.getClient()
      const transport = await getTransport(client)
      if (grants.get(owner)?.release !== release)
        throw new DOMException("This operation was aborted", "AbortError")
      if (!isLoopbackDaemonUrl(transport.baseUrl))
        throw new Error("Desktop 只向已核实的本机 daemon 申领普通凭据。")
      const resource = new SessionAccessResource(transport)
      currentDocument.resource = resource
      const configured = process.env.VYKOR_DESKTOP_SESSION_PROJECTS
      const projectIds = configured
        ?.split(",")
        .map((id) => id.trim())
        .filter(Boolean)
      const grant = await resource.issue(
        {
          origin,
          clientId: currentDocument.id,
          readDesktopExtensions: true,
          operations: [...SESSION_WRITE_OPERATIONS],
          ...(projectIds === undefined
            ? {
                allRegisteredProjects: true,
                includeUnassigned: true,
                allowManagedOutsideProject: true,
              }
            : { projectIds }),
        },
        { signal: AbortSignal.timeout(15_000) }
      )
      revoke = () => {
        revoke = undefined
        void resource.revoke({ id: grant.id }, { signal: AbortSignal.timeout(5_000) }).catch(() => undefined)
      }
      if (grants.get(owner)?.release !== release || mainDocumentOrigin(ctx, event) !== origin) {
        revoke()
        throw new Error("主窗口页面已切换，请从当前页面重新连接。")
      }
      // The daemon keeps temporary ownership while at least one grant remains valid.
      // Complete the replacement before revoking the previous grant.
      previous?.release()
      previous = undefined
      expiration = setTimeout(release, Math.max(0, grant.expiresAt - Date.now()))
      expiration.unref()
      setRendererConnection(owner, origin, new URL(transport.baseUrl).origin)
      const credential = {
        baseUrl: transport.baseUrl,
        token: grant.token,
        expiresAt: grant.expiresAt,
        readAccessId: grant.id,
      }
      observeNativeRevocations?.(owner, client, document)
      return {
        client,
        signal: lifetime.signal,
        credential,
        scopedClient: new VykorClient({
          ...credential,
          handshakeTimeoutMs: 10_000,
          fetch: (url, init) => {
            const headers = new Headers(init?.headers)
            headers.set("origin", origin)
            return fetch(url, { ...init, headers })
          },
        }),
      }
    })()
      .then((grant) => {
        const entry = grants.get(owner)
        if (entry?.release === release) entry.pending = false
        return grant
      })
      .catch((error) => {
        if (
          previous &&
          !previous.signal.aborted &&
          !document.aborted &&
          grants.get(owner)?.release === release &&
          mainDocumentOrigin(ctx, event) === origin
        ) {
          grants.set(owner, previous)
          dispose(false)
        } else release()
        throw error
      })
    grants.set(owner, { release, result, signal: lifetime.signal, pending: true })
    return result
  }
}

const desktopClaims = new WeakMap<AppContext, ReturnType<typeof rendererSessionAccess>>()

export function desktopRendererSessionAccess(
  ctx: AppContext
): ReturnType<typeof rendererSessionAccess> {
  let claim = desktopClaims.get(ctx)
  if (!claim) {
    claim = rendererSessionAccess(
      ctx,
      desktopSessionService.connection,
      (client) => desktopSessionService.daemonTransport(client),
      (owner) => desktopSessionService.bindings.documentSignal(owner),
      (owner, client, document) => {
        void desktopSessionService.activitySubscriptions.open(client, owner, document).catch(() => undefined)
      }
    )
    desktopClaims.set(ctx, claim)
  }
  return claim
}
