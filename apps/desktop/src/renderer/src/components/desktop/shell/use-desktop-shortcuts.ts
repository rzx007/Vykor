import { useEffect, useRef, useSyncExternalStore } from "react"
import { matchKeybindingPress, parseKeybinding } from "tinykeys"

import {
  desktopShortcuts,
  getShortcut,
  getShortcutRevision,
  subscribeShortcutChanges,
  type DesktopShortcutId,
} from "@renderer/components/desktop/shell/desktop-shortcuts"

export type DesktopShortcutActions = Partial<Record<DesktopShortcutId, () => void>>

export function useDesktopShortcuts(actions: DesktopShortcutActions): void {
  const revision = useSyncExternalStore(subscribeShortcutChanges, getShortcutRevision)
  const actionsRef = useRef(actions)

  useEffect(() => {
    actionsRef.current = actions
  }, [actions])

  useEffect(() => {
    // Desktop bindings are single chords. Match them directly so keyboards that
    // report a valid key but no physical code can still use letter shortcuts.
    const ids = Object.keys(desktopShortcuts) as DesktopShortcutId[]
    const shortcuts = ids.flatMap((id) => {
      if (!(id in actionsRef.current)) return []
      return getShortcut(id).bindings.map((binding) => ({ id, press: parseKeybinding(binding)[0] }))
    })
    function onKeyDown(event: KeyboardEvent): void {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229) return
      if (!event.key || !(event.ctrlKey || event.metaKey)) return
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest(".desktop-terminal, .monaco-editor")) return
      const shortcut = shortcuts.find(({ press }) => matchKeybindingPress(event, press))
      if (!shortcut) return
      const editable = target?.closest("[contenteditable='true']")
      if (editable && (!editable.hasAttribute("data-prompt-input") ||
          !["searchChats", "openFiles", "openBrowser", "togglePanel"].includes(shortcut.id))) return
      event.preventDefault()
      actionsRef.current[shortcut.id]?.()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [revision])
}
