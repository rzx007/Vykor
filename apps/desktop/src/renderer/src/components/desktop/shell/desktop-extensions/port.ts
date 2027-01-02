import { copyPluginAppJson } from "@vykor/protocol"
import { isDesktopExtensionMethod } from "@shared/desktop-extension-methods"
import type { SessionActionHost } from "./session-actions"
import type {
  DesktopExtensionContext,
  DesktopExtensionKey,
  DesktopExtensionSurface,
  DesktopExtensionSnapshot,
  DesktopExtensionsAPI,
} from "@shared/desktop-extension-types"

type Topic = "surface" | "context"
type CatalogAuthority = Pick<DesktopExtensionSnapshot, "connectionGeneration" | "revision" | "online" | "catalogEpoch">

function isEmptySessionCursor(value: unknown): boolean {
  return !!value && typeof value === "object" && "cursor" in value && value.cursor === null &&
    Object.keys(value).length === 1
}
export interface FrameInputs {
  catalog?: CatalogAuthority | null
  pageAI?: Record<string, string[]>
  scope?: string | null
  sessionSignal?: AbortSignal
  emptySessionRoute?: boolean
  handleAction?: SessionActionHost["handleAction"]
  context: DesktopExtensionContext
  surface: DesktopExtensionSurface
  connected: boolean
  collapsed: boolean
  open: (key: DesktopExtensionKey, expectedConnectionGeneration?: number) => Promise<void>
  close: (key: DesktopExtensionKey) => Promise<void>
}

export function bindFramePort(
  frame: HTMLIFrameElement,
  bindingId: string,
  api: DesktopExtensionsAPI,
  read: () => FrameInputs,
  fail: (error: string) => void,
  observeCatalog?: (listener: (snapshot: CatalogAuthority) => void) => () => void
) {
  let live = true
  let readyPeer: Window | null = null
  let connecting = false
  let handshaken = false
  let version = 1
  let port: MessagePort | undefined
  let nextId = 0
  let frameTick = 0
  let deliveryGeneration = 0
  let catalogEpoch = 0
  let observedCatalog: CatalogAuthority | undefined
  let lastCatalog = ""
  let lastAvailability = ""
  let visible = false
  let subscribed = false
  let actionScope = new AbortController()
  let eventSequence = 0
  const pending = new Set<string>()
  const draftRequests = new Set<string>()
  const topics = new Map<Topic, { sent: string; sequence: number }>()
  const send = (data: object) => {
    if (live) port?.postMessage({ version, ...data })
  }
  // Main may finish activating a message while the first visibility acknowledgment is in flight.
  let pendingActivation: object | undefined
  const offPage = api.onPageEvent?.(({ bindingId: target, data }) => {
    if (target !== bindingId || !live) return
    if (port) send(data)
    else if ("event" in data && data.event === "activation") pendingActivation = data
    else pendingActivation = undefined
  })
  const sessionChanged = async () => {
    if (!live || !visible || !subscribed) return
    const epoch = deliveryGeneration,
      sequence = ++eventSequence
    const { context, surface, sessionSignal, emptySessionRoute } = read()
    if (sessionSignal?.aborted || (!sessionSignal && !emptySessionRoute)) return
    try {
      const value = await api.request({
        bindingId,
        request: { version: 1, id: "session-" + ++nextId, method: "session.subscribe" },
        context,
        surface,
      })
      const current = read()
      const sessionIsCurrent = sessionSignal
        ? !sessionSignal.aborted && current.sessionSignal === sessionSignal
        : current.emptySessionRoute && !current.sessionSignal && isEmptySessionCursor(value)
      if (
        live &&
        visible &&
        subscribed &&
        epoch === deliveryGeneration &&
        sequence === eventSequence &&
        sessionIsCurrent
      )
        send({ event: "session", value })
    } catch {
      /* A concurrent close or revocation invalidates this notification. */
    }
  }
  const offSession = api.onSessionChanged?.((event) => {
    if (event.bindingId === bindingId) void sessionChanged()
  })

  // A queued authorization may finish after the surface has moved, collapsed or changed source.
  const publish = () => {
    frameTick = 0
    const inputs = read()
    if (!live || !inputs.connected || inputs.collapsed) {
      for (const subscription of topics.values()) {
        subscription.sent = ""
        subscription.sequence++
      }
      return
    }
    for (const [name, subscription] of topics) {
      if (!inputs.surface.visible && name === "context") continue
      const value = JSON.stringify(inputs[name])
      if (subscription.sent === value) continue
      subscription.sent = value
      const sequence = ++subscription.sequence
      const epoch = deliveryGeneration
      void api
        .request({
          bindingId,
          request: { version: 1, id: "event-" + ++nextId, method: name + ".read" },
          context: inputs.context,
          surface: inputs.surface,
        })
        .then((result) => {
          const current = read()
          if (
            live &&
            epoch === deliveryGeneration &&
            topics.get(name) === subscription &&
            sequence === subscription.sequence &&
            current.connected &&
            !current.collapsed &&
            (name === "surface" || current.surface.visible) &&
            JSON.stringify(current[name]) === value
          ) {
            send({ event: name, value: result })
          }
        })
        .catch(() => {
          if (sequence === subscription.sequence) subscription.sent = ""
        })
    }
  }
  const update = () => {
    const inputs = read()
    const current = observedCatalog ?? inputs.catalog
    const catalog = JSON.stringify([current?.connectionGeneration, current?.revision, current?.online, current?.catalogEpoch])
    if (catalog !== lastCatalog) {
      lastCatalog = catalog
      catalogEpoch++
    }
    const availability = JSON.stringify([
      catalogEpoch,
      inputs.connected,
      inputs.collapsed,
      inputs.surface.visible,
      inputs.scope,
      inputs.emptySessionRoute,
    ])
    if (availability !== lastAvailability) {
      lastAvailability = availability
      deliveryGeneration++
      pendingActivation = undefined
      actionScope.abort()
      for (const id of draftRequests) send({ id, error: "草稿请求已取消" })
      draftRequests.clear()
      actionScope = new AbortController()
      visible = current?.online !== false && inputs.connected && !inputs.collapsed && inputs.surface.visible
      if (port && api.setFrameVisible) {
        void api
          .setFrameVisible({ bindingId, visible })
          .then(sessionChanged)
          .catch(() => {})
      }
      for (const subscription of topics.values()) subscription.sent = ""
    }
    if (current?.online !== false && inputs.connected && readyPeer && !port) void connect()
    if (live && topics.size && !frameTick) frameTick = requestAnimationFrame(publish)
  }

  const handle = async ({ data }: MessageEvent) => {
    const id = data?.id
    if (
      !live ||
      data?.version !== version ||
      typeof id !== "string" ||
      !id ||
      id.length > 128 ||
      (pending.has(id) && data.method !== "cancel")
    )
      return
    if (data.method === "cancel") {
      const { context, surface } = read()
      if (pending.has(id)) void api.request({ bindingId, request: { version: 1, id, method: "cancel" }, context, surface }).catch(() => {})
      return
    }
    if (pending.size >= 16 || !isDesktopExtensionMethod(data.method)) {
      send({ id, error: "无效的桌面请求" })
      return
    }
    if (data.method === "files.download") {
      const { filename, blob } = data.params ?? {}
      const inputs = read()
      if (!(blob instanceof Blob) || typeof filename !== "string" || !filename.trim() || filename.length > 255 ||
        !visible || !inputs.connected || inputs.collapsed || !inputs.surface.visible ||
        !frame.ownerDocument.hasFocus() || frame.ownerDocument.activeElement !== frame) {
        send({ id, error: "请在已授权的当前插件页面发起下载" })
        return
      }
      // Never forward a caller-supplied URL, path or File handle to Electron.
      const url = URL.createObjectURL(new Blob([blob], { type: "application/octet-stream" }))
      pending.add(id)
      try {
        const accepted = await api.request({
          bindingId, request: { version: 1, id, method: "files.download", params: { filename, url } },
          context: inputs.context, surface: inputs.surface,
        })
        send(accepted === true ? { id, result: true } : { id, error: "下载未开始" })
      } catch {
        send({ id, error: "下载未获授权或页面已关闭" })
      } finally {
        URL.revokeObjectURL(url)
        pending.delete(id)
      }
      return
    }
    let params
    try {
      params = copyPluginAppJson(data.params ?? {}, 256 * 1024 + 64)
    } catch {
      send({ id, error: "无效的桌面请求参数" })
      return
    }
    if (!params || typeof params !== "object" || Array.isArray(params)) {
      send({ id, error: "无效的桌面请求参数" })
      return
    }
    const inputs = read()
    const sessionSignal = inputs.sessionSignal
    const sessionMethod = data.method.startsWith("session.") ||
      data.method === "navigation.revealMessage" || data.method === "composer.insert"
    const emptySessionRequest = !sessionSignal && inputs.emptySessionRoute &&
      (data.method === "session.readSummary" || data.method === "session.subscribe")
    if (sessionMethod && !emptySessionRequest && (!sessionSignal || sessionSignal.aborted)) {
      if (data.method === "session.subscribe" && params.active === false) subscribed = false
      send({ id, error: "会话读取权限已失效" })
      return
    }
    const subscriptionTopic =
      data.method === "context.subscribe"
        ? "context"
        : data.method === "surface.subscribe"
          ? "surface"
          : undefined
    if (
      (subscriptionTopic || data.method === "session.subscribe") &&
      params.active === false &&
      Object.keys(params).length === 1
    ) {
      if (subscriptionTopic) topics.delete(subscriptionTopic)
      else {
        subscribed = false
        void api
          .request({
            bindingId,
            context: inputs.context,
            surface: inputs.surface,
            request: { version: 1, id, method: "session.subscribe", params },
          })
          .catch(() => {})
      }
      send({ id, result: null })
      return
    }
    if (observedCatalog?.online === false || !inputs.connected || inputs.collapsed || !inputs.surface.visible) {
      send({ id, error: "桌面连接已暂停" })
      return
    }
    pending.add(id)
    if (data.method === "composer.insert") draftRequests.add(id)
    const epoch = deliveryGeneration
    const catalog = catalogEpoch
    try {
      const result = await api.request({
        bindingId,
        request: { version: 1, id, method: data.method, params },
        context: inputs.context,
        surface: inputs.surface,
      })
      const action = data.method === "navigation.revealMessage" || data.method === "composer.insert"
        ? result as { actionId: string; sessionId: string }
        : undefined
      const current = read()
      const sessionIsCurrent = emptySessionRequest
        ? current.emptySessionRoute && !current.sessionSignal
        : sessionSignal && !sessionSignal.aborted && current.sessionSignal === sessionSignal
      const canDeliver = live && epoch === deliveryGeneration && current.connected &&
        !current.collapsed && current.surface.visible && (!sessionMethod || sessionIsCurrent)
      if (action && (!canDeliver || !current.handleAction)) {
        void api.discardSessionAction({ bindingId, actionId: action.actionId }).catch(() => {})
      }
      if (!canDeliver) return
      if (emptySessionRequest) {
        const isEmpty = data.method === "session.readSummary"
          ? result === null
          : isEmptySessionCursor(result)
        if (!isEmpty) {
          send({ id, error: "当前会话已切换" })
          return
        }
      }
      if (action) {
        const success = await current.handleAction?.(
          data.method,
          { ...action, bindingId },
          typeof params.text === "string" ? params.text : "",
          actionScope.signal
        )
        const after = read()
        const revealedInSameSession =
          data.method === "navigation.revealMessage" && after.scope === action.sessionId
        if (live && after.connected && catalog === catalogEpoch && sessionSignal && !sessionSignal.aborted &&
            after.sessionSignal === sessionSignal && (epoch === deliveryGeneration || revealedInSameSession)) {
          send(success ? { id, result: true } : { id, error: "宿主操作未完成" })
        }
      } else if (data.method === "view.open" || data.method === "view.close") {
        const { key, expectedConnectionGeneration } = result as {
          key: DesktopExtensionKey
          expectedConnectionGeneration?: number
        }
        if (data.method === "view.open") await current.open(key, expectedConnectionGeneration)
        else await current.close(key)
        if (live && epoch === deliveryGeneration && read().connected) send({ id, result: null })
      } else {
        if (data.method === "session.subscribe") subscribed = true
        if (subscriptionTopic)
          topics.set(subscriptionTopic, {
            sent: JSON.stringify(inputs[subscriptionTopic]),
            sequence: 0,
          })
        send({ id, result })
        update()
      }
    } catch {
      if (epoch === deliveryGeneration && read().connected) send({ id, error: "宿主未能完成请求" })
    } finally {
      pending.delete(id)
      draftRequests.delete(id)
    }
  }
  async function connect() {
    const peer = readyPeer
    if (!live || !peer || connecting || port || peer !== frame.contentWindow ||
      !read().connected || observedCatalog?.online === false)
      return
    connecting = true
    const epoch = deliveryGeneration
    try {
      if (!handshaken) {
        if (await api.handshake({ bindingId }) !== "ready") return
        handshaken = true
      }
      if (!live || peer !== frame.contentWindow || !read().connected) return
      if (api.setFrameVisible) await api.setFrameVisible({ bindingId, visible })
      if (!live || peer !== frame.contentWindow || !read().connected || epoch !== deliveryGeneration)
        return
      const channel = new MessageChannel()
      port = channel.port1
      port.onmessage = (event) => {
        void handle(event)
      }
      peer.postMessage({ type: version === 2 ? "vykor.plugin-view.connect" : "vykor.desktop.connect", version }, "*", [channel.port2])
      if (version === 2) {
        send({ event: "connected", desktop: true, pageAI: read().pageAI })
        if (pendingActivation) send(pendingActivation)
        pendingActivation = undefined
      }
    } catch {
      if (live && read().connected && epoch === deliveryGeneration) {
        readyPeer = null
        fail("无法连接插件页面")
      }
    } finally {
      connecting = false
      if (live && read().connected && epoch !== deliveryGeneration) void connect()
    }
  }
  const handshake = (event: MessageEvent) => {
    const peer = frame.contentWindow
    if (
      !live || !peer || event.source !== peer || event.origin !== "null" || ![1, 2].includes(event.data?.version)
    )
      return
    if (event.data?.type === "vykor.desktop.error") {
      fail("插件页面运行失败")
      return
    }
    if (readyPeer) return
    if (event.data?.version === 2 && event.data.type === "vykor.plugin-view.ready") version = 2
    else if (event.data?.version !== 1 || event.data.type !== "vykor.desktop.ready") return
    readyPeer = peer
    void connect()
  }

  update()
  const offCatalog = observeCatalog?.(snapshot => {
    observedCatalog = snapshot
    update()
  })
  window.addEventListener("message", handshake)
  return {
    update,
    dispose() {
      live = false
      actionScope.abort()
      offSession?.()
      offPage?.()
      if (version === 2) port?.postMessage({ version, event: "disconnect" })
      offCatalog?.()
      window.removeEventListener("message", handshake)
      if (frameTick) cancelAnimationFrame(frameTick)
      port?.close()
      topics.clear()
    },
  }
}
