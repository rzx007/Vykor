import type { IpcMainInvokeEvent, WebContents } from "electron"
import { randomUUID } from "node:crypto"
import { DESKTOP_DOCUMENT_HEADER } from "@vykor/protocol"
import { VykorClient, type HttpTransport } from "@rzx/client"
import { IpcEvents } from "@shared/ipc-channels"
import type { DesktopSessionConnection } from "@shared/session-types"
import type { AppContext } from "../../core/app-context"
import { desktopDocumentProjectIds, mainDocumentOrigin } from "../../core/ipc/trusted-sender"
import { isLoopbackDaemonUrl } from "../daemon-autostart/daemon-surface"
import { setRendererConnection } from "@main/core/services/document-security"
import { desktopSessionService, type DesktopSessionConnection as MainDaemonConnection } from "./session-service"

interface RendererSessionAccess {
  connection: DesktopSessionConnection
  client: VykorClient
  scopedClient: VykorClient
  signal: AbortSignal
  projectRestricted: boolean
}

async function readRegistration(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  const expected = "ready\n"
  const decoder = new TextDecoder()
  let reply = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) throw new TypeError("后台在确认桌面窗口连接前断开。")
    reply += decoder.decode(value)
    if (reply.startsWith(expected)) return
    if (!expected.startsWith(reply)) throw new Error("后台返回的桌面连接状态无效。")
  }
}

async function waitForClose(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  for (;;) {
    if ((await reader.read()).done) return
  }
}

export function rendererSessionAccess(
  ctx: AppContext,
  connection: Pick<MainDaemonConnection, "getClient" | "onInvalidated" | "invalidateIfDaemonReplaced">,
  getTransport: (client: VykorClient) => Promise<HttpTransport>,
  documentSignal: (owner: WebContents) => AbortSignal,
  observeNativeRevocations?: (owner: WebContents, client: VykorClient, document: AbortSignal) => void
) {
  const documents = new Map<WebContents, { release: () => void; result: Promise<RendererSessionAccess> }>()
  connection.onInvalidated(() => {
    for (const entry of documents.values()) entry.release()
  })
  const recheckDaemon = (client: VykorClient): void => {
    try {
      connection.invalidateIfDaemonReplaced?.(client)
    } catch (error) {
      console.warn("未能核对后台登记。", error)
    }
  }

  return (event: Pick<IpcMainInvokeEvent, "sender" | "senderFrame">): Promise<RendererSessionAccess> => {
    const origin = mainDocumentOrigin(ctx, event)
    if (!origin) throw new Error("只有可信主窗口的顶层页面可以连接后台。")
    const owner = event.sender
    const document = documentSignal(owner)
    document.throwIfAborted()
    const current = documents.get(owner)
    if (current) return current.result

    const lifetime = new AbortController()
    const signal = lifetime.signal
    const connectionId = randomUUID()
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    let registered = false
    const release = () => {
      const current = documents.get(owner)?.release === release
      if (current) {
        documents.delete(owner)
        setRendererConnection(owner, origin)
      }
      lifetime.abort()
      void reader?.cancel().catch(() => undefined)
      document.removeEventListener("abort", release)
      if (current && registered && !document.aborted && mainDocumentOrigin(ctx, event) === origin)
        owner.send(IpcEvents.sessionConnectionClosed, connectionId)
    }
    document.addEventListener("abort", release, { once: true })

    const result = (async () => {
      const client = await connection.getClient()
      try {
        const transport = await getTransport(client)
        signal.throwIfAborted()
        const { baseUrl, token } = transport
        if (!isLoopbackDaemonUrl(baseUrl) || !token)
          throw new Error("桌面窗口需要已核实的本机后台连接。")
        const projectIds = desktopDocumentProjectIds()
        // Bound registration setup only. The acknowledged stream lives as long as its window document.
        const opening = setTimeout(
          () => lifetime.abort(new DOMException("连接后台窗口超时。", "TimeoutError")), 15_000
        ).unref()
        try {
          const response = await transport.requestResponse("/session-access/desktop", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ origin, clientId: connectionId, projectIds }),
            redirect: "error",
            signal,
          })
          reader = response.body?.getReader()
          if (!reader) throw new Error("后台未建立桌面窗口连接。")
          await readRegistration(reader)
        } finally {
          clearTimeout(opening)
        }
        signal.throwIfAborted()
        if (mainDocumentOrigin(ctx, event) !== origin)
          throw new Error("主窗口页面已切换，请从当前页面重新连接。")
        const daemon = new URL(baseUrl).origin
        setRendererConnection(owner, origin, {
          daemon, token, connectionId,
          matches: (frame) => !signal.aborted && mainDocumentOrigin(ctx, { sender: owner, senderFrame: frame }) === origin,
        })
        registered = true
        void waitForClose(reader).catch(() => undefined).then(() => {
          if (signal.aborted) return
          release()
          recheckDaemon(client)
        })
        observeNativeRevocations?.(owner, client, document)
        return {
          client,
          signal,
          connection: { baseUrl, connectionId },
          projectRestricted: projectIds !== undefined,
          scopedClient: new VykorClient({
            baseUrl, token,
            handshakeTimeoutMs: 10_000,
            fetch: (url, init) => {
              const headers = new Headers(init?.headers)
              // Terminal creation is reserved for Main, which adds device-protected startup values.
              if (!(init?.method === "POST" && new URL(url instanceof Request ? url.url : url).pathname === "/terminals"))
                headers.set("origin", origin)
              headers.set(DESKTOP_DOCUMENT_HEADER, connectionId)
              return fetch(url, {
                ...init, headers, redirect: "error", credentials: "omit", cache: "no-store",
                signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
              })
            },
          }),
        }
      } catch (error) {
        if (!signal.aborted) recheckDaemon(client)
        throw error
      }
    })().catch((error: unknown) => {
      release()
      throw error
    })
    documents.set(owner, { release, result })
    return result
  }
}

const desktopConnections = new WeakMap<AppContext, ReturnType<typeof rendererSessionAccess>>()

export function desktopRendererSessionAccess(
  ctx: AppContext
): ReturnType<typeof rendererSessionAccess> {
  let connect = desktopConnections.get(ctx)
  if (!connect) {
    connect = rendererSessionAccess(
      ctx,
      desktopSessionService.connection,
      (client) => desktopSessionService.daemonTransport(client),
      (owner) => desktopSessionService.bindings.documentSignal(owner),
      (owner, client, document) => {
        void desktopSessionService.activitySubscriptions.open(client, owner, document).catch(() => undefined)
      }
    )
    desktopConnections.set(ctx, connect)
  }
  return connect
}
