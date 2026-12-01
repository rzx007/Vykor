import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { useAppearance } from "@renderer/components/appearance/appearance-provider"
import {
  desktopExtensionKey,
  type DesktopExtensionEntry,
  type DesktopExtensionKey,
  type DesktopExtensionPreferenceChange,
  type DesktopExtensionSnapshot,
} from "@shared/desktop-extension-types"
import { entryKey, ExtensionContext, findEntry, pageCategory } from "./context"
import { FloatingLayer, type FloatingView } from "./floating-layer"
import { SessionViewsProvider } from "./session-views"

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
  const [snapshot, setSnapshot] = useState<DesktopExtensionSnapshot | null>(null)
  const catalogObservers = useRef(new Set<(snapshot: DesktopExtensionSnapshot) => void>())
  const [catalogError, setCatalogError] = useState(false)
  const snapshotRef = useRef(snapshot)
  const generation = useRef(0)
  const restoreSource = useRef<string | null>(null)
  const focusOrder = useRef(0)
  const [views, setViews] = useState<FloatingView[]>([])
  const [visible, setVisible] = useState(document.visibilityState !== "hidden")

  const apply = useCallback((token: number, next: DesktopExtensionSnapshot) => {
    if (token !== generation.current) return
    setCatalogError(false)
    snapshotRef.current = next
    for (const listener of catalogObservers.current) listener(next)
    setSnapshot(next)
    const restore = next.online && restoreSource.current !== next.sourceKey
    if (restore) restoreSource.current = next.sourceKey
    setViews((previous) => {
      const kept = previous.filter(
        (view) =>
          view.entry.sourceKey === next.sourceKey &&
          (!next.online || !!findEntry(next, view.entry, "shell.floating"))
      )
      if (restore) {
        for (const entry of next.entries.filter((item) => item.placement === "shell.floating")) {
          const layout = next.prefs.floating[desktopExtensionKey(entry)]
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
  }, [])

  const observeCatalog = useCallback((listener: (snapshot: DesktopExtensionSnapshot) => void) => {
    catalogObservers.current.add(listener)
    return () => { catalogObservers.current.delete(listener) }
  }, [])

  const refreshCatalog = useCallback(() => {
    if (!api) return
    const token = ++generation.current
    void api.snapshot().then(next => apply(token, next)).catch(() => {
      if (token === generation.current) setCatalogError(true)
    })
  }, [api, apply])
  useEffect(() => {
    if (!api) return
    const off = api.onChanged(next => apply(++generation.current, next))
    refreshCatalog()
    return () => {
      generation.current++
      off()
    }
  }, [api, apply, refreshCatalog])

  useEffect(() => {
    const changed = () => setVisible(document.visibilityState !== "hidden")
    document.addEventListener("visibilitychange", changed)
    return () => document.removeEventListener("visibilitychange", changed)
  }, [])

  const preset = preferences?.palettePreset
  const pluginPreset = preset && typeof preset === "object" && "pluginId" in preset ? preset : null
  const selectedTheme = findEntry(snapshot, pluginPreset, "appearance.theme")
  useLayoutEffect(() => {
    setExtensionTheme(selectedTheme ?? null)
    return () => setExtensionTheme(null)
  }, [selectedTheme, setExtensionTheme])

  const save = async (change: DesktopExtensionPreferenceChange) => {
    if (!snapshot) throw new Error("桌面扩展设置尚未就绪")
    const token = ++generation.current
    apply(token, await api.savePreference({ sourceKey: snapshot.sourceKey, change }))
  }
  const importVisual = async () => {
    if (!snapshot) throw new Error("桌面扩展设置尚未就绪")
    const token = ++generation.current
    apply(token, await api.importStartVisual({ sourceKey: snapshot.sourceKey }))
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
