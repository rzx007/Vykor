// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { LocalDocumentPreview } from "../local-document-preview"

it("does not reuse an old result when switching A-B-A before the new document loads", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const first = new ArrayBuffer(4), second = new ArrayBuffer(8)
  const render = (name: string, bytes: ArrayBuffer) => act(async () => root.render(<LocalDocumentPreview name={name} bytes={bytes} />))
  try {
    await render("A.pdf", first)
    const frame = host.querySelector("iframe")!
    await act(async () => window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow,
      data: { type: "document:error", detail: "Old A failed" },
    })))
    expect(host.textContent).toContain("Old A failed")
    await render("B.pdf", second)
    expect(host.querySelector('[role="status"]')).not.toBeNull()
    await render("A.pdf", first)
    expect(host.querySelector('[role="status"]')).not.toBeNull()
    expect(host.textContent).not.toContain("Old A failed")
    await act(async () => window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow,
      data: { type: "document:loaded" },
    })))
    expect(host.querySelector('[role="status"]')).toBeNull()
  } finally {
    await act(async () => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it("works on Web without a Desktop bridge or AppearanceProvider and sends only local bytes to its opaque sandbox", async () => {
  vi.stubGlobal("desktop", undefined)
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.createElement("div")
  document.body.append(host)
  const root = createRoot(host)
  const bytes = new ArrayBuffer(4)
  try {
    await act(async () =>
      root.render(
        <LocalDocumentPreview name="真实名称.pdf" bytes={bytes} />
      )
    )
    const frame = host.querySelector("iframe")!
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts")
    expect(frame.src).toBe(new URL("document-preview/index.html", document.baseURI).href)
    const post = vi.spyOn(frame.contentWindow!, "postMessage")
    const message = (source: Window | null, type: string, detail?: string) =>
      act(() =>
        window.dispatchEvent(new MessageEvent("message", { source, data: { type, detail } }))
      )
    message(window, "document:ready")
    expect(post).not.toHaveBeenCalled()
    message(frame.contentWindow, "document:ready")
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({ type: "document:open", name: "真实名称.pdf", bytes }),
      "*"
    )
    message(window, "document:error", "unrelated")
    expect(host.querySelector('[role="alert"]')).toBeNull()
    message(frame.contentWindow, "document:loaded")
    expect(host.querySelector('[role="status"]')).toBeNull()
    message(frame.contentWindow, "document:error", "文件已损坏")
    expect(host.textContent).toContain("文件已损坏")
    await act(async () => (host.querySelector("button") as HTMLButtonElement).click())
    expect(post).toHaveBeenCalledTimes(2)
    expect(host.querySelector('[role="alert"]')).toBeNull()
  } finally {
    act(() => root.unmount())
    host.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT")
  }
})

it("updates actual document colors when the root theme changes without a provider", async () => {
  vi.stubGlobal("desktop", undefined)
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const previousClass = document.documentElement.className
  const host = document.createElement("div"), root = createRoot(host)
  document.body.append(host)
  const computed = vi.spyOn(window, "getComputedStyle").mockImplementation(() => ({
    backgroundColor: document.documentElement.classList.contains("dark") ? "rgb(0, 0, 0)" : "rgb(255, 255, 255)",
    color: "rgb(1, 2, 3)", borderTopColor: "rgb(4, 5, 6)",
  }) as CSSStyleDeclaration)
  try {
    await act(async () => root.render(<LocalDocumentPreview name="theme.pdf" bytes={new ArrayBuffer(4)} />))
    const frame = host.querySelector("iframe")!
    const post = vi.spyOn(frame.contentWindow!, "postMessage")
    await act(async () => window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow, data: { type: "document:ready" } })))
    const initial = post.mock.calls.length
    await act(async () => document.documentElement.classList.toggle("dark"))
    expect(post.mock.calls.length).toBe(initial + 1)
    expect(post).toHaveBeenLastCalledWith(expect.objectContaining({ colors: expect.objectContaining({
      background: document.documentElement.classList.contains("dark") ? "rgb(0, 0, 0)" : "rgb(255, 255, 255)",
    }) }), "*")
  } finally {
    await act(async () => root.unmount())
    document.documentElement.className = previousClass
    host.remove()
    computed.mockRestore()
    vi.restoreAllMocks(); vi.unstubAllGlobals()
  }
})
