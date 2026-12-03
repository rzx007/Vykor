import { DESKTOP_DOCUMENT_HEADER } from "@vykor/protocol"
import type { OnBeforeSendHeadersListenerDetails, Session, WebContents, WebFrameMain } from "electron"

export interface IsolatedDocumentPolicy {
  authorizeRequest(request: IsolatedDocumentRequest): boolean
  isPluginFrame(ownerId: number, frameTreeNodeId: number): boolean
}
const policies = new WeakMap<Session, Map<string, IsolatedDocumentPolicy>>()
const authenticationSessions = new WeakSet<Session>()
const rendererConnections = new WeakMap<WebContents, { page: string; connection?: DaemonDocumentConnection }>()

interface DaemonDocumentConnection {
  daemon: string
  token: string
  connectionId: string
  matches(frame: WebFrameMain): boolean
}

export function setRendererConnection(contents: WebContents, page: string, connection?: DaemonDocumentConnection): void {
  if (contents.isDestroyed()) {
    rendererConnections.delete(contents)
    return
  }
  const session = contents.session
  rendererConnections.set(contents, { page, connection })
  sessionPolicies(session)
  if (!connection || authenticationSessions.has(session)) return

  const { webRequest } = session
  authenticationSessions.add(session)
  const authenticatedRequests = new Set<number>()
  webRequest.onBeforeSendHeaders((details, callback) => {
    const authorization = authenticatedRenderer(details)
    const assertions = Object.entries(details.requestHeaders)
      .filter(([name]) => name.toLowerCase() === DESKTOP_DOCUMENT_HEADER)
    if (authorization && (assertions.length !== 1 || assertions[0]![1] !== authorization.connectionId)) {
      callback({ cancel: true })
      return
    }
    if (!authorization && !assertions.length) {
      callback({ requestHeaders: details.requestHeaders })
      return
    }
    const requestHeaders = Object.fromEntries(Object.entries(details.requestHeaders).filter(([name]) =>
      !["authorization", DESKTOP_DOCUMENT_HEADER].includes(name.toLowerCase())
    ))
    if (authorization) {
      authenticatedRequests.add(details.id)
      requestHeaders.Authorization = "Bearer " + authorization.token
      requestHeaders[DESKTOP_DOCUMENT_HEADER] = authorization.connectionId
    }
    callback({ requestHeaders })
  })
  webRequest.onHeadersReceived((details, callback) => {
    const redirect = details.statusCode >= 300 && details.statusCode < 400 &&
      Object.keys(details.responseHeaders ?? {}).some(key => key.toLowerCase() === "location")
    callback({ cancel: authenticatedRequests.delete(details.id) && redirect })
  })
  webRequest.onErrorOccurred(({ id }) => { authenticatedRequests.delete(id) })
}

function authenticatedRenderer(details: Pick<OnBeforeSendHeadersListenerDetails,
  "webContents" | "frame" | "initiatorOrigin" | "method" | "resourceType" | "url"
>): DaemonDocumentConnection | undefined {
  const { webContents, frame, initiatorOrigin, method, resourceType, url } = details
  if (!webContents || !frame || frame !== webContents.mainFrame || method === "OPTIONS" || resourceType !== "xhr")
    return undefined
  const renderer = rendererConnections.get(webContents)
  if (renderer?.connection && initiatorOrigin === renderer.page &&
      URL.parse(url)?.origin === renderer.connection.daemon && renderer.connection.matches(frame))
    return renderer.connection
  return undefined
}
export function registerIsolatedDocumentPolicy(
  session: Session,
  scheme: string,
  policy: IsolatedDocumentPolicy
): void {
  const entries = sessionPolicies(session)
  const prior = entries.get(scheme)
  if (prior && prior !== policy) throw new Error("isolated_document_policy_already_registered")
  entries.set(scheme, policy)
}

/** Electron permits one onBeforeRequest listener per session. */
function sessionPolicies(session: Session): Map<string, IsolatedDocumentPolicy> {
  const prior = policies.get(session)
  if (prior) return prior
  const registered = new Map<string, IsolatedDocumentPolicy>()
  policies.set(session, registered)
  session.webRequest.onBeforeRequest((details, callback) => {
    let cancel = false
    try {
      const frame = details.frame
      const owner = details.webContentsId
      const destination = new URL(details.url)
      const target = registered.get(destination.protocol.slice(0, -1))
      const renderer = details.webContents && rendererConnections.get(details.webContents)
      // A registered app frame cannot load another app's scheme or a nested frame.
      const isolated =
        owner !== undefined &&
        frame &&
        [...registered.values()].some(
          (value) =>
            value.isPluginFrame(owner, frame.frameTreeNodeId) ||
            (frame.parent && value.isPluginFrame(owner, frame.parent.frameTreeNodeId))
        )
      if (isolated) cancel = true
      else if (target)
        cancel = !target.authorizeRequest({
          ownerId: owner,
          url: details.url,
          method: details.method,
          resourceType: details.resourceType,
          frameTreeNodeId: frame?.frameTreeNodeId,
          parentFrameTreeNodeId: frame?.parent?.frameTreeNodeId,
          mainFrameTreeNodeId: details.webContents?.mainFrame.frameTreeNodeId,
        })
      else if (renderer && ["xhr", "webSocket"].includes(details.resourceType)) {
        const origin = destination.protocol + "//" + destination.host
        const devSocketOrigin = renderer.page.replace(/^http/, "ws")
        cancel = origin !== renderer.page && origin !== renderer.connection?.daemon && origin !== devSocketOrigin
      }
    } catch {
      cancel = true
    }
    callback({ cancel })
  })
  return registered
}

export interface IsolatedDocumentRequest {
  ownerId?: number
  url: string
  method: string
  resourceType: string
  frameTreeNodeId?: number
  parentFrameTreeNodeId?: number
  mainFrameTreeNodeId?: number
}
