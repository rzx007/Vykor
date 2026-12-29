// @vitest-environment jsdom
import { act, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { useDesktopShortcuts } from "../use-desktop-shortcuts"
import { clearShortcutBinding, resetAllShortcutBindings } from "../desktop-shortcuts"

let root: Root
let container: HTMLDivElement
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); resetAllShortcutBindings(); container = document.createElement("div"); document.body.append(container); root = createRoot(container) })
afterEach(() => { act(() => root.unmount()); container.remove(); resetAllShortcutBindings(); vi.unstubAllGlobals() })
function Harness() {
  const [count, setCount] = useState(0)
  useDesktopShortcuts({ toggleSidebar: () => setCount((value) => value + 1) })
  return <div><output>{count}</output><div className="desktop-terminal"><input /></div></div>
}
function press(target: EventTarget, isComposing = false) { target.dispatchEvent(new KeyboardEvent("keydown", { key: "b", code: "KeyB", ctrlKey: true, bubbles: true, cancelable: true, isComposing })) }

it("updates the actual keyboard handler after clearing and restoring a binding", () => {
  act(() => root.render(<Harness />))
  act(() => press(window))
  expect(container.querySelector("output")!.textContent).toBe("1")
  act(() => { clearShortcutBinding("toggleSidebar") })
  act(() => press(window))
  expect(container.querySelector("output")!.textContent).toBe("1")
  act(() => { resetAllShortcutBindings() })
  act(() => press(window))
  expect(container.querySelector("output")!.textContent).toBe("2")
})

it("lets terminal and input-method key events pass without performing an application command", () => {
  act(() => root.render(<Harness />))
  act(() => { press(container.querySelector("input")!); press(window, true) })
  expect(container.querySelector("output")!.textContent).toBe("0")
})

it("opens global search from a prompt but keeps IME and other editors independent", () => {
  const searchChats = vi.fn()
  function Search() {
    useDesktopShortcuts({ searchChats })
    return <div contentEditable data-prompt-input="" />
  }
  act(() => root.render(<Search />))
  const editor = container.firstElementChild!
  const search = (isComposing = false) => editor.dispatchEvent(
    new KeyboardEvent("keydown", { key: "k", code: "KeyK", ctrlKey: true, bubbles: true, isComposing })
  )
  search(true)
  expect(searchChats).not.toHaveBeenCalled()
  search()
  expect(searchChats).toHaveBeenCalledOnce()
  editor.removeAttribute("data-prompt-input")
  search()
  expect(searchChats).toHaveBeenCalledOnce()
})

it("recognizes a file shortcut even when the keyboard reports a letter without a scan code", () => {
  const openFiles = vi.fn()
  function FileShortcut() {
    useDesktopShortcuts({ openFiles })
    return <div contentEditable data-prompt-input="" />
  }
  act(() => root.render(<FileShortcut />))
  const editor = container.firstElementChild!
  const pressFiles = (init: KeyboardEventInit) => editor.dispatchEvent(new KeyboardEvent("keydown", {
    key: "E", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true, ...init,
  }))
  pressFiles({ isComposing: true })
  pressFiles({ repeat: true })
  expect(openFiles).not.toHaveBeenCalled()
  expect(pressFiles({})).toBe(false)
  expect(openFiles).toHaveBeenCalledOnce()
})
