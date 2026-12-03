// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { AttachmentDocumentPanel } from "../attachment-document-panel"
import type { AttachmentSource } from "@renderer/components/desktop/image-viewer/image-source"
import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"

vi.mock("@renderer/components/desktop/tools/files/local-document-preview", () => ({
  LocalDocumentPreview: ({ name }: { name: string }) => <div data-preview>{name}</div>,
}))

it("reads a PDF using the captured SDK scope and removes bytes when that scope expires", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const controller = new AbortController()
  const getScoped = vi.fn(async () => ({ id: "pdf", status: "ready", displayName: "report.pdf", mediaType: "application/pdf", sizeBytes: 4 }))
  const downloadScoped = vi.fn(async () => new Response(new Uint8Array([1,2,3,4]).buffer))
  const connection = { signal: controller.signal, attachments: { getScoped, downloadScoped } } as unknown as SidebarConnection
  const source: AttachmentSource = { kind: "attachment", assetId: "pdf", name: "report.pdf", sessionId: "child", access: {
    id: "scope", sessionId: "child", agent: { parentSessionID: "parent", taskID: "task" },
    attachmentRead: { connection, signal: controller.signal }, isCurrent: () => !controller.signal.aborted,
    subscribe(listener) { controller.signal.addEventListener("abort", listener); return () => controller.signal.removeEventListener("abort", listener) },
  } }
  const host = document.createElement("div"), root = createRoot(host)
  try {
    await act(async () => root.render(<AttachmentDocumentPanel source={source} />))
    expect(host.querySelector("[data-preview]")?.textContent).toBe("report.pdf")
    expect(getScoped).toHaveBeenCalledWith({ assetID: "pdf", sessionID: "child", agent: source.access!.agent }, expect.anything())
    await act(async () => controller.abort())
    expect(host.querySelector("[data-preview]")).toBeNull()
    expect(host.textContent).toContain("已失效")
  } finally { await act(async () => root.unmount()); vi.unstubAllGlobals() }
})
