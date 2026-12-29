import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Button } from "@renderer/components/ui/button"
import {
  desktopExtensionKey,
  sameExtensionDocument,
  type DesktopExtensionEntry,
  type DesktopExtensionSnapshot,
} from "@shared/desktop-extension-types"
import { entryKey, findEntry, useDesktopExtensions } from "./context"
import { bindFramePort } from "./port"
import { useSessionViews } from "./session-views"

type Mount = { bindingId: string; url: string }

// A new instance waits until an older mount/release of the same logical document finishes.
const documentQueues = new Map<string, Promise<void>>()
function withDocument(key: string, action: () => Promise<void>) {
  const done = (documentQueues.get(key) ?? Promise.resolve()).then(action).catch((error) => {
    console.warn("桌面扩展文档操作失败", error)
  })
  documentQueues.set(key, done)
  void done.then(() => {
    if (documentQueues.get(key) === done) documentQueues.delete(key)
  })
}

interface FrameProps {
  entry: DesktopExtensionEntry
  collapsed?: boolean
  sessionId?: string
  onClose?: () => void
  onMounted?: (bindingId: string) => void
  connectionGeneration?: number
  fallback?: ReactNode
}

export function ExtensionFrame(props: FrameProps) {
  const host = useDesktopExtensions()!
  const live = findEntry(host.snapshot, props.entry, props.entry.placement)
  const [bindingId, setBindingId] = useState<string | null>(null)
  const replaced = bindingId !== null && !!host.snapshot?.reloadRequiredBindings.includes(bindingId)
  const [document, setDocument] = useState<{
    entry: DesktopExtensionEntry
    retired: boolean
    invalidatedCatalog?: DesktopExtensionSnapshot | null
  }>({
    entry: props.entry,
    retired: false,
  })
  const { entry, retired } = document
  if (
    host.snapshot &&
    (entry.sourceKey !== host.snapshot.sourceKey ||
      (host.snapshot.online && !host.catalogError && !live))
  )
    return null
  if (live && !retired) {
    const reduced = entry.approvedCapabilities.some(
      (cap) => !live.approvedCapabilities.includes(cap)
    )
    if (!sameExtensionDocument(live, entry) || replaced) {
      // Replacing the install pauses the pinned page. Losing a grant also removes its private DOM.
      if (reduced) setDocument({ entry, retired: true })
    } else if (reduced || live.approvedCapabilities.length !== entry.approvedCapabilities.length) {
      setDocument({ entry: live, retired: false })
    }
  }
  if (retired) {
    if (!props.sessionId && props.fallback) return props.fallback
    return (
      <div
        role="status"
        aria-label={entry.title}
        className="grid h-full place-content-center justify-items-center gap-3"
      >
        <span>插件权限已变更，旧页面已关闭。</span>
        {props.sessionId && live && !host.catalogError && (
          <Button
            variant="outline"
            onClick={() => {
              if (host.snapshot === document.invalidatedCatalog) host.refreshCatalog()
              else setDocument({ entry: live, retired: false })
            }}
          >
            {host.snapshot === document.invalidatedCatalog ? "刷新目录" : "重新打开页面"}
          </Button>
        )}
      </div>
    )
  }
  return (
    <MountedFrame
      key={JSON.stringify(entry.approvedCapabilities)}
      {...props}
      entry={entry}
      replaced={replaced}
      onMounted={(id) => {
        setBindingId(id)
        props.onMounted?.(id)
      }}
      onRevoked={() => {
        // Main can revoke this document before the renderer receives the updated installation.
        setDocument((current) => ({ ...current, retired: true, invalidatedCatalog: host.snapshot }))
      }}
    />
  )
}

function MountedFrame({
  entry: pinned,
  collapsed = false,
  sessionId,
  fallback,
  onClose,
  onMounted,
  connectionGeneration,
  replaced,
  onRevoked,
}: FrameProps & { replaced: boolean; onRevoked: () => void }) {
  const [mount, setMount] = useState<Mount | null>(null)
  const [error, setError] = useState("")
  const element = useRef<HTMLIFrameElement>(null)
  const host = useDesktopExtensions()!
  const observeCatalog = host.observeCatalog
  const sessionViews = useSessionViews()
  const [started, setStarted] = useState(!sessionId)
  const workbenchPaused =
    pinned.placement === "main.page" && (!host.snapshot?.online || host.catalogError)
  const inputs = {
    host,
    collapsed,
    sessionViews,
    onClose,
    onMounted,
    replaced,
    onRevoked,
    workbenchPaused,
    error,
  }
  const current = useRef(inputs)
  const connection = useRef<ReturnType<typeof bindFramePort> | null>(null)
  const api = window.desktop.desktopExtensions
  // A pending mount can be retried on recovery. A mounted document keeps its DOM and local edits.
  const shouldMount = started && ((host.snapshot?.online && !workbenchPaused) || !!mount)

  useLayoutEffect(() => {
    current.current = inputs
    if (!started && !collapsed && sessionId === sessionViews?.sessionId) setStarted(true)
    connection.current?.update()
  })

  useEffect(() => {
    if (!shouldMount) return
    let disposed = false
    let owned: Mount | undefined
    // Workbenches share one main area. Release it before mounting a different entry on this connection.
    const key =
      pinned.placement === "main.page"
        ? "workbench:" + connectionGeneration
        : desktopExtensionKey(pinned)
    withDocument(key, async () => {
      if (disposed) return
      setError("")
      try {
        owned = await api.mount({
          key: entryKey(pinned),
          expectedPackageDigest: pinned.packageDigest,
          ...(sessionId && { sessionId }),
          ...(connectionGeneration !== undefined && {
            expectedConnectionGeneration: connectionGeneration,
          }),
        })
        if (!disposed) {
          setMount(owned)
          current.current.onMounted?.(owned.bindingId)
        }
      } catch {
        if (!disposed) {
          const latest = current.current
          if (sessionId && (latest.collapsed || latest.sessionViews?.sessionId !== sessionId)) {
            setStarted(false)
          } else {
            setError("无法加载插件页面")
          }
        }
      }
    })
    const off = api.onRevoked(({ bindingId }) => {
      if (owned?.bindingId === bindingId && !current.current.error) current.current.onRevoked()
    })
    return () => {
      disposed = true
      off()
      withDocument(key, async () => {
        if (owned) await api.release({ bindingId: owned.bindingId })
      })
    }
  }, [api, pinned, sessionId, shouldMount, connectionGeneration])

  useLayoutEffect(() => {
    const frame = element.current
    if (!mount || !frame || error) return
    const read = () => {
      const { host, collapsed, sessionViews, onClose, replaced, workbenchPaused } = current.current
      const rect = frame.getBoundingClientRect()
      const entry = findEntry(host.snapshot, pinned, pinned.placement)
      const followingSession = pinned.placement === "shell.floating" && pinned.followSession === true
      const routeReady = sessionViews?.sessionRouteReady === true
      return {
        catalog: host.snapshot,
        context: host.context,
        scope: sessionId || pinned.followSession ? sessionViews?.sessionId : undefined,
        sessionSignal: sessionId || pinned.followSession ? sessionViews?.sessionSignal : undefined,
        emptySessionRoute: followingSession && routeReady && sessionViews?.sessionId === null,
        handleAction: sessionViews?.handleAction,
        open: async (
          key: Parameters<typeof host.open>[0],
          expectedConnectionGeneration?: number
        ) => {
          const target = host.snapshot?.entries.find(
            (e) => desktopExtensionKey(e) === desktopExtensionKey(key)
          )
          if (target?.placement === "main.page" || expectedConnectionGeneration !== undefined) {
            if (expectedConnectionGeneration === undefined) throw new Error("工作台连接未确认")
            await host.open(key, expectedConnectionGeneration)
          } else if (
            target?.placement === "conversation.view" ||
            target?.placement === "tools.panel"
          ) {
            if (!sessionViews) throw new Error("当前会话不可用")
            sessionViews.open(key)
          } else await host.open(key)
        },
        close: async (key: Parameters<typeof host.close>[0]) => {
          if (onClose && desktopExtensionKey(key) === desktopExtensionKey(pinned)) {
            onClose()
            return
          }
          const view = sessionViews?.views.find(
            (v) =>
              v.sessionId === sessionId && desktopExtensionKey(v.entry) === desktopExtensionKey(key)
          )
          if (view) sessionViews!.close(view.id)
          else await host.close(key)
        },
        collapsed,
        pageAI: pinned.pageAI,
        connected: !workbenchPaused && !replaced && !!entry && sameExtensionDocument(entry, pinned) &&
          (!followingSession || routeReady),
        surface: {
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          pixelRatio: window.devicePixelRatio || 1,
          visible:
            !workbenchPaused &&
            host.windowVisible &&
            !collapsed &&
            rect.width > 0 &&
            rect.height > 0,
        },
      }
    }
    const port = bindFramePort(frame, mount.bindingId, api, read, setError, observeCatalog)
    connection.current = port
    const observer = new ResizeObserver(port.update)
    observer.observe(frame)
    window.addEventListener("resize", port.update)
    return () => {
      port.dispose()
      connection.current = null
      observer.disconnect()
      window.removeEventListener("resize", port.update)
    }
  }, [api, error, mount, observeCatalog, pinned, sessionId])

  useEffect(() => {
    if (error && mount) void api.release({ bindingId: mount.bindingId }).catch(() => {})
  }, [api, error, mount])
  if (error)
    return (
      <div title={error} className="size-full">
        {fallback ?? (
          <p role="status" className="p-2 text-xs">
            {error}
          </p>
        )}
      </div>
    )
  if (!mount) return null
  const offline = !host.snapshot?.online && (!!sessionId || pinned.followSession)
  return (
    <>
      {offline && (
        <p role="status" className="p-3 text-sm text-muted-foreground">
          会话已断开，正在等待重新连接。
        </p>
      )}
      <iframe
        ref={element}
        sandbox="allow-scripts"
        title={pinned.title}
        src={mount.url}
        className={offline ? "invisible size-full border-0" : "block size-full border-0"}
        onError={() => setError("无法加载插件页面")}
      />
    </>
  )
}
