import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { useAppearance } from "@renderer/components/appearance/appearance-provider"
import { useSidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import {
  desktopExtensionEntries,
  desktopExtensionKey,
  type DesktopExtensionEntry,
  type DesktopExtensionHostSnapshot,
  type DesktopExtensionKey,
  type DesktopExtensionPreferenceChange,
  type DesktopExtensionSnapshot,
} from "@shared/desktop-extension-types"
import { entryKey, ExtensionContext, findEntry, pageCategory } from "./context"
import { FloatingLayer, type FloatingView } from "./floating-layer"
import { SessionViewsProvider } from "./session-views"
import { useScopedDesktopCatalog } from "./catalog"
import { useStartupPreview } from "./startup-preview"

export function DesktopExtensionsProvider({
  pathname,
  onOpenWorkbench,
  children,
}: {
  pathname: string
  onOpenWorkbench: (key: string, connectionGeneration: number) => Promise<void>
  children: ReactNode
}) {
  const api = window.desktop?.desktopExtensions
  const { preferences, resolvedTheme, resolvedReducedMotion, setExtensionTheme } = useAppearance()
  const connection = useSidebarConnection()
  const [hostSnapshot, setHostSnapshot] = useState<DesktopExtensionHostSnapshot | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [messageActions, setMessageActions] = useState<import("@shared/desktop-extension-types").PluginMessageAction[]>([])
  useEffect(() => api?.onPageEvent?.(({ bindingId, data }) => {
    if (!bindingId && "actions" in data && Array.isArray(data.actions)) setMessageActions(data.actions)
  }), [api])
  const [hostError, setHostError] = useState(false)
  const catalogEpoch = hostSnapshot?.catalogEpoch ?? 0
  const direct = useScopedDesktopCatalog(connection, refresh, catalogEpoch)
  const snapshot = useMemo<DesktopExtensionSnapshot | null>(() => {
    if (!hostSnapshot) return null
    const catalog = direct?.catalog
    if (hostError || !hostSnapshot.online || !catalog || catalog.revision !== hostSnapshot.revision ||
        !connection?.readAccessId || connection.signal.aborted || hostSnapshot.readAccessId !== connection.readAccessId)
      return { ...hostSnapshot, online: false, entries: [], settingsByPlugin: {} }
    return { ...hostSnapshot, ...desktopExtensionEntries(catalog, hostSnapshot.sourceKey) }
  }, [hostSnapshot, direct, connection, hostError])
  const catalogObservers = useRef(new Set<(snapshot: DesktopExtensionSnapshot) => void>())
  const catalogError = hostError || !!direct?.failed
  const lastAppearance = useRef<DesktopExtensionSnapshot | null>(null)
  const previous = lastAppearance.current
  const canRetainAppearance = snapshot && previous && !catalogError &&
    (hostSnapshot?.online || hostSnapshot?.refreshing) &&
    previous.sourceKey === snapshot.sourceKey &&
    previous.connectionGeneration === snapshot.connectionGeneration &&
    previous.readAccessId === snapshot.readAccessId &&
    previous.readAccessId === connection?.readAccessId &&
    !connection?.signal.aborted &&
    (previous.catalogEpoch ?? 0) === catalogEpoch
  const appearanceSnapshot = !snapshot?.online && canRetainAppearance
    ? { ...previous, prefs: snapshot.prefs, localAssets: snapshot.localAssets }
    : snapshot
  const snapshotRef = useRef(snapshot)
  const generation = useRef(0)
  const restoreSource = useRef<string | null>(null)
  const focusOrder = useRef(0)
  const [views, setViews] = useState<FloatingView[]>([])
  const [visible, setVisible] = useState(document.visibilityState !== "hidden")

  const applyHost = useCallback((token: number, next: DesktopExtensionHostSnapshot) => {
    if (token !== generation.current) return
    setHostError(false)
    setHostSnapshot(next)
  }, [])

  useLayoutEffect(() => {
    snapshotRef.current = snapshot
    if (!snapshot) return
    for (const listener of catalogObservers.current) listener(snapshot)
    const restore = snapshot.online && restoreSource.current !== snapshot.sourceKey
    if (restore) restoreSource.current = snapshot.sourceKey
    setViews((previous) => {
      const kept = previous.filter(
        (view) =>
          view.entry.sourceKey === snapshot.sourceKey &&
          (!snapshot.online || !!findEntry(snapshot, view.entry, "shell.floating"))
      )
      if (restore) {
        for (const entry of snapshot.entries.filter((item) => item.placement === "shell.floating")) {
          const layout = snapshot.prefs.floating[desktopExtensionKey(entry)]
          if (
            layout?.restore &&
            layout.open &&
            !kept.some((view) => desktopExtensionKey(view.entry) === desktopExtensionKey(entry))
          ) {
            kept.push({ entry, focus: 0, load: 0 })
          }
        }
      }
      return kept
    })
  }, [snapshot])
  useLayoutEffect(() => {
    if (snapshot?.online) lastAppearance.current = snapshot
    else if (!canRetainAppearance) lastAppearance.current = null
  }, [snapshot, canRetainAppearance])

  const observeCatalog = useCallback((listener: (snapshot: DesktopExtensionSnapshot) => void) => {
    catalogObservers.current.add(listener)
    return () => { catalogObservers.current.delete(listener) }
  }, [])

  const refreshHost = useCallback(() => {
    if (!api) return
    const token = ++generation.current
    void api.snapshot().then(next => applyHost(token, next)).catch(() => {
      if (token === generation.current) setHostError(true)
    })
  }, [api, applyHost])
  const refreshCatalog = useCallback(() => {
    refreshHost()
    setRefresh((current) => current + 1)
  }, [refreshHost])
  useEffect(() => {
    if (!api) return
    const off = api.onChanged(next => applyHost(++generation.current, next))
    refreshHost()
    return () => {
      generation.current++
      off()
    }
  }, [api, applyHost, refreshHost, connection])

  useEffect(() => {
    const changed = () => setVisible(document.visibilityState !== "hidden")
    document.addEventListener("visibilitychange", changed)
    return () => document.removeEventListener("visibilitychange", changed)
  }, [])

  const preset = preferences?.palettePreset
  const pluginPreset = preset && typeof preset === "object" && "pluginId" in preset ? preset : null
  const selectedTheme = findEntry(appearanceSnapshot, pluginPreset, "appearance.theme")
  const startupAppearance = useStartupPreview({
    api, snapshot, selectedTheme, failed: catalogError, signal: connection?.signal,
  })
  const theme = selectedTheme ?? startupAppearance?.theme ?? null
  useLayoutEffect(() => {
    setExtensionTheme(theme)
    return () => setExtensionTheme(null)
  }, [theme, setExtensionTheme])

  const save = async (change: DesktopExtensionPreferenceChange) => {
    if (!snapshot) throw new Error("桌面扩展设置尚未就绪")
    const token = ++generation.current
    applyHost(token, await api.savePreference({ sourceKey: snapshot.sourceKey, change }))
  }
  const importVisual = async () => {
    if (!snapshot) throw new Error("桌面扩展设置尚未就绪")
    const token = ++generation.current
    applyHost(token, await api.importStartVisual({ sourceKey: snapshot.sourceKey }))
  }
  const open = async (key: DesktopExtensionKey, expectedConnectionGeneration?: number) => {
    const current = snapshotRef.current
    const workbench = findEntry(current, key, "main.page")
    if (expectedConnectionGeneration !== undefined &&
      (!workbench || catalogError || current?.connectionGeneration !== expectedConnectionGeneration)) {
      throw new Error("工作台连接已变化")
    }
    if (workbench && current && !catalogError) {
      await onOpenWorkbench(desktopExtensionKey(key), current.connectionGeneration)
      return
    }
    const entry = findEntry(snapshotRef.current, key, "shell.floating")
    if (!entry) throw new Error("浮窗已不可用")
    await save({ kind: "floating", key: entryKey(key), open: true })
    if (!findEntry(snapshotRef.current, key, "shell.floating")) return
    const focus = ++focusOrder.current
    setViews((previous) => {
      const existing = previous.find(
        (view) => desktopExtensionKey(view.entry) === desktopExtensionKey(key)
      )
      // Moving an iframe's DOM node in the stack would navigate it and clear its local state.
      return existing
        ? previous.map((view) => (view === existing ? { ...view, focus } : view))
        : [...previous, { entry, focus: 0, load: 0 }]
    })
  }
  const close = async (key: DesktopExtensionKey) => {
    await save({ kind: "floating", key: entryKey(key), open: false })
    setViews((previous) =>
      previous.filter((view) => desktopExtensionKey(view.entry) !== desktopExtensionKey(key))
    )
  }
  const reload = (entry: DesktopExtensionEntry) => {
    setViews((previous) =>
      previous.map((view) =>
        desktopExtensionKey(view.entry) === desktopExtensionKey(entry)
          ? { ...view, entry, load: view.load + 1 }
          : view
      )
    )
  }

  return (
    <ExtensionContext.Provider
      value={{
        snapshot,
        messageActions,
        appearanceSnapshot,
        startupAppearance,
        observeCatalog,
        catalogError,
        refreshCatalog,
        context: {
          page: pageCategory(pathname),
          theme: resolvedTheme,
          reducedMotion: resolvedReducedMotion,
        },
        windowVisible: visible,
        save,
        importVisual,
        open,
        close,
      }}
    >
      <SessionViewsProvider pathname={pathname}>
        {children}
        <FloatingLayer views={views} reload={reload} />
      </SessionViewsProvider>
    </ExtensionContext.Provider>
  )
}
