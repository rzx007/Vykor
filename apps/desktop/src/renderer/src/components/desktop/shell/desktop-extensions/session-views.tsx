import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { useDesktopSessionStore } from "@renderer/stores/desktop-session"
import {
  desktopExtensionKey,
  type DesktopExtensionEntry,
  type DesktopExtensionKey,
} from "@shared/desktop-extension-types"
import { useDesktopExtensions } from "./context"
import { ExtensionFrame } from "./frame"
import { useSessionActions, type SessionActionHost } from "./session-actions"

type ResidentView = { id: string; entry: DesktopExtensionEntry; sessionId: string }
type SessionViewHost = SessionActionHost & {
  sessionId: string | null
  sessionSignal?: AbortSignal
  sessionRouteReady: boolean
  views: ResidentView[]
  selected: string | null
  panelRequest: { id: string; sessionId: string } | null
  open(key: DesktopExtensionKey): void
  close(id: string): void
  selectChat(): void
  place(id: string, element: HTMLElement | null): void
}
const SessionViews = createContext<SessionViewHost | null>(null)
export const useSessionViews = () => useContext(SessionViews)
const viewId = (entry: DesktopExtensionKey, sessionId: string) =>
  JSON.stringify([sessionId, desktopExtensionKey(entry)])

export function SessionViewsProvider({
  pathname,
  children,
}: {
  pathname: string
  children: ReactNode
}) {
  const host = useDesktopExtensions()!
  const snapshot = host.snapshot
  const readAccess = useDesktopSessionStore((s) => s.sessionReadAccess)
  const confirmed = useDesktopSessionStore((s) => s.sessionView?.session.id === s.activeSessionId ? s.activeSessionId : null)
  const currentSession =
    confirmed && readAccess?.sessionID === confirmed && !readAccess.signal.aborted &&
      pathname === "/conversation/" + encodeURIComponent(confirmed) ? confirmed : null
  const api = window.desktop?.desktopExtensions
  const [reported, setReported] = useState<{ sessionId: string | null; access: typeof readAccess }>()
  const sessionRouteReady = reported?.sessionId === currentSession && reported.access === readAccess
  const sessionId = sessionRouteReady ? currentSession : null
  const [views, setViews] = useState<ResidentView[]>([])
  const [selection, setSelection] = useState<Record<string, string | undefined>>({})
  const [panelRequest, setPanelRequest] = useState<SessionViewHost["panelRequest"]>(null)
  const [anchors, setAnchors] = useState<Record<string, HTMLElement | null>>({})
  const selected =
    views.find((v) => v.sessionId === sessionId && v.id === selection[v.sessionId])?.id ?? null
  const selectChat = () => {
    if (sessionId) setSelection((s) => ({ ...s, [sessionId]: undefined }))
  }
  const actions = useSessionActions(sessionId, selectChat)
  const place = useCallback((id: string, element: HTMLElement | null) => {
    setAnchors((old) => {
      if (old[id] === element || (!element && !old[id])) return old
      const next = { ...old }
      if (element) next[id] = element
      else delete next[id]
      return next
    })
  }, [])
  useLayoutEffect(() => {
    let live = true
    setReported(undefined)
    if (api?.setSessionRoute)
      void api
        .setSessionRoute({ sessionId: currentSession })
        .then(() => {
          if (live && (!currentSession || !readAccess?.signal.aborted))
            setReported({ sessionId: currentSession, access: readAccess })
        })
        .catch(() => {})
    return () => {
      live = false
    }
  }, [api, currentSession, readAccess, snapshot?.sourceKey, snapshot?.online])

  useEffect(() => {
    if (!snapshot) return
    setViews((previous) =>
      previous.filter(
        (view) =>
          view.entry.sourceKey === snapshot.sourceKey &&
          (!snapshot.online ||
            snapshot.entries.some(
              (entry) =>
                desktopExtensionKey(entry) === desktopExtensionKey(view.entry) &&
                entry.placement === view.entry.placement
            ))
      )
    )
  }, [snapshot])
  const open = (key: DesktopExtensionKey) => {
    const entry =
      snapshot?.online &&
      snapshot.entries.find((e) => desktopExtensionKey(e) === desktopExtensionKey(key))
    if (!sessionId || !entry || !["conversation.view", "tools.panel"].includes(entry.placement))
      throw new Error("会话视图已不可用")
    const id = viewId(entry, sessionId)
    setViews((previous) =>
      previous.some((v) => v.id === id) ? previous : [...previous, { id, sessionId, entry }]
    )
    if (entry.placement === "conversation.view")
      setSelection((prev) => ({ ...prev, [sessionId]: id }))
    else setPanelRequest({ id, sessionId })
  }
  const close = (id: string) => {
    setViews((previous) => previous.filter((v) => v.id !== id))
    setSelection((previous) =>
      Object.fromEntries(Object.entries(previous).filter(([, selected]) => selected !== id))
    )
    setPanelRequest((previous) => (previous?.id === id ? null : previous))
  }
  return (
    <SessionViews.Provider
      value={{
        ...actions.host,
        sessionId,
        sessionSignal: sessionId ? readAccess?.signal : undefined,
        sessionRouteReady,
        views,
        selected,
        panelRequest,
        open,
        close,
        selectChat,
        place,
      }}
    >
      {children}
      {views.map((view) => (
        <ResidentFrame
          key={view.id}
          view={view}
          anchor={view.sessionId === sessionId ? anchors[view.id] : null}
        />
      ))}
      {actions.dialog}
    </SessionViews.Provider>
  )
}

export function SessionViewAnchor({ id }: { id: string }) {
  const place = useSessionViews()?.place
  const attach = useCallback(
    (node: HTMLDivElement | null) => {
      place?.(id, node)
    },
    [place, id]
  )
  return <div ref={attach} className="size-full min-h-0" />
}

function ResidentFrame({ view, anchor }: { view: ResidentView; anchor?: HTMLElement | null }) {
  const element = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const frame = element.current
    if (!anchor || !frame) return
    const position = () => {
      const { left, top, width, height } = anchor.getBoundingClientRect()
      Object.assign(frame.style, {
        left: left + "px",
        top: top + "px",
        width: width + "px",
        height: height + "px",
      })
    }
    position()
    const observer = new ResizeObserver(position)
    observer.observe(anchor)
    window.addEventListener("resize", position)
    window.addEventListener("scroll", position, true)
    return () => {
      observer.disconnect()
      window.removeEventListener("resize", position)
      window.removeEventListener("scroll", position, true)
    }
  }, [anchor])
  return (
    <div ref={element} hidden={!anchor} className="fixed z-10 overflow-hidden bg-conversation">
      <ExtensionFrame entry={view.entry} sessionId={view.sessionId} collapsed={!anchor} />
    </div>
  )
}
