// @vitest-environment jsdom
import { createHash } from "node:crypto"
import { act, useState } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DesktopSessionPart } from "@shared/session-types"
import { VykorApiError } from "@rzx/client"
import { CURRENT_PROTOCOL_VERSION } from "@vykor/protocol"

vi.mock("@renderer/stores/desktop-session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@renderer/stores/desktop-session")>()
  return { ...actual, useDesktopSessionStore: () => null }
})

import { AssistantMessage } from "../assistant-message"
import { TooltipProvider } from "@renderer/components/ui/tooltip"
import { sourcePart as pluginSource } from "../../tool-details/__test__/plugin-ui-history-fixture"
import { summarizePart } from "../../../../../../../../../../../packages/server/src/http/mappers/part-wire-view.js"
import { buildAssistantContent } from "../../models/message-render-model"
import { useToolDetails } from "../../tool-details/use-tool-details"
import { ImageGalleryProvider, ImageViewerProvider, useConversationImageScope } from "@renderer/components/desktop/image-viewer/image-viewer-provider"
import type { ImageSource } from "@renderer/components/desktop/image-viewer/image-source"
import { ImageViewerPanel } from "@renderer/components/desktop/image-viewer/image-viewer-panel"
import { useImagePreview } from "@renderer/components/desktop/image-viewer/use-chat-image-preview"

import { ConversationScrollerProvider } from "../../../transcript/conversation-scroller"
import { TranscriptAccess } from "../../../transcript/transcript-access"
import type { SessionReadAccess } from "@renderer/stores/desktop-session/session-observation"
import { SidebarQuery, type SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"

let detailConnection: SidebarConnection | undefined
let readAccess: SessionReadAccess | undefined
let readController: AbortController
function stubToolDetails(readPart: SidebarConnection["readPart"], readPartImage?: SidebarConnection["readPartImage"], attachments?: SidebarConnection["attachments"]) {
  detailConnection = { readPart, readPartImage, attachments, signal: new AbortController().signal } as SidebarConnection
  readAccess = undefined
}
function scopeFor(sessionID?: string) {
  if (!sessionID || !detailConnection) return undefined
  if (readAccess?.sessionID !== sessionID) {
    readController?.abort()
    readController = new AbortController()
    readAccess = { sessionID, connection: detailConnection, signal: readController.signal }
  }
  return readAccess
}

const openReadImage = vi.fn()

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  ;(
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  openReadImage.mockClear()
  detailConnection = undefined
  readAccess = undefined
  container.remove()
  delete document.documentElement.dataset.reducedMotion
  delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
    .IS_REACT_ACT_ENVIRONMENT
})

function part(
  toolName: string,
  input: Record<string, unknown>,
  options: Partial<DesktopSessionPart> = {}
): DesktopSessionPart {
  return {
    id: "tool-1",
    sessionId: "s1",
    messageId: "m1",
    seq: 1,
    type: "tool",
    toolUseId: "call-1",
    toolName,
    input,
    status: "completed",
    metadata: {},
    createdAt: 1,
    updatedAt: 2,
    ...options,
  } as DesktopSessionPart
}

function OpenedReadImage({ source }: { source: ImageSource }) {
  const { preview } = useImagePreview(source)
  return preview && <output aria-label="大图已加载">{preview.bytes.byteLength}</output>
}

function TranscriptFixture({ parts, streaming, showToolSummary, onOpenFile, showTurn, showViewer = false, hideViewer = false }: {
  parts: DesktopSessionPart[]
  streaming: boolean
  showToolSummary: boolean
  showTurn: boolean
  showViewer?: boolean
  hideViewer?: boolean
  onOpenFile: (path: string, line?: number) => void
}) {
  const sessionId = parts[0]?.sessionId
  const read = scopeFor(sessionId)
  const scopes = useConversationImageScope(sessionId, parts, undefined, read)
  const [opened, setOpened] = useState<ImageSource>()
  return <TranscriptAccess.Provider value={read}>
    <ImageViewerProvider onOpenImage={(source) => { openReadImage(source); setOpened(source) }}>
      <ImageGalleryProvider access={scopes} getGallery={() => undefined}>
        {showTurn && <TooltipProvider><AssistantMessage
          parts={parts}
          streaming={streaming}
          showToolSummary={showToolSummary}
          onOpenFile={onOpenFile}
          canOpenReview={false}
          onOpenReview={vi.fn()}
          onOpenTerminal={vi.fn()}
        /></TooltipProvider>}
      </ImageGalleryProvider>
    </ImageViewerProvider>
    {opened && !hideViewer && (showViewer
      ? <ImageViewerPanel scopeId={`session:${sessionId}`} source={opened} />
      : <OpenedReadImage source={opened} />)}
  </TranscriptAccess.Provider>
}

function render(
  parts: DesktopSessionPart[],
  streaming = false,
  onOpenFile = vi.fn(),
  showToolSummary = true,
  showTurn = true
) {
  act(() => root.render(<TranscriptFixture {...{ parts, streaming, showToolSummary, onOpenFile, showTurn }} />))
}

function groupLabel(): Element | null {
  return container.querySelector(
    'section[aria-label="工具活动组"] [data-slot="tool-group-label"]'
  )
}

function click(text: string) {
  const button = [...container.querySelectorAll("button")].find((item) =>
    item.textContent?.includes(text)
  )
  expect(button, `button containing ${text}`).toBeDefined()
  act(() => button!.click())
  return button!
}

it.each([true, false])(
  "leaves empty assistant status to TaskDuration (streaming=%s)",
  (streaming) => {
    render([], streaming)
    expect(container.textContent).toBe("")
    expect(container.querySelector('[role="status"]')).toBeNull()
  }
)

describe("tool details display names", () => {
  const openDetails = () => {
    const button = container.querySelector<HTMLButtonElement>(
      'section[aria-label="工具活动组"] button[aria-expanded="false"]'
    )
    expect(button).not.toBeNull()
    act(() => button!.click())
  }

  it.each([
    [{}, "打开终端", "操作已结束"],
    [{ command: "echo ok" }, "运行命令", "运行了命令"],
  ])(
    "keeps TerminalOpen wording consistent in rows and completed groups: %j",
    (input, label, completed) => {
      const call = part("TerminalOpen", input, { output: "TERMINAL_RESULT" })
      render([call], false, vi.fn(), false)
      expect(container.textContent).toContain(label)
      openDetails()
      expect(container.textContent).toContain("TERMINAL_RESULT")
      render(
        [
          call,
          { ...call, id: "second-tool", toolUseId: "second-call", seq: 2 },
          {
            ...part("", {}, { id: "answer", seq: 3, messageId: "m2", type: "text" }),
            text: "Finished",
          },
        ],
        false,
        vi.fn(),
        false
      )
      expect(container.textContent).toContain(completed)
    }
  )

  it.each(["exec", "command", "ex_ec", "shell", "bASh", "S_h_e_l_l", "mcp__shell__exec"])(
    "keeps a third-party name in the expanded detail heading: %s",
    (toolName) => {
      render([
        part(
          toolName,
          { command: "echo third-party", query: "needle" },
          {
            metadata: {
              shellDisplayName: "PowerShell from unrelated metadata",
              shellDialect: "pwsh",
            },
            output: "THIRD_PARTY_RESULT",
          }
        ),
      ])
      openDetails()
      expect(container.textContent).toContain(toolName)
      expect(container.textContent).not.toContain("PowerShell from unrelated metadata")
      expect(container.textContent).toContain("THIRD_PARTY_RESULT")
      expect(container.querySelector("[data-shell-command]")).toBeNull()
    }
  )

  it.each(["Shell", "Bash"])("keeps the actual %s display name when details open", (toolName) => {
    render([
      part(
        toolName,
        { command: "echo ok" },
        {
          metadata: { shellDisplayName: "PowerShell 7.6" },
          output: "SHELL_RESULT",
        }
      ),
    ])
    openDetails()
    expect(container.textContent).toContain("PowerShell 7.6")
    expect(container.textContent).toContain("SHELL_RESULT")
    expect(container.querySelector("[data-shell-command]")?.textContent).toBe("echo ok")
    expect(container.querySelector("[data-shell-output]")?.textContent).toContain("SHELL_RESULT")
  })
})

describe("inline tool group status", () => {
  beforeEach(() => {
    document.documentElement.dataset.reducedMotion = "true"
  })
  const label = groupLabel

  it.each([
    { names: ["Shell", "Shell"], label: "运行了命令" },
    { names: ["Edit", "Write"], label: "编辑了文件" },
    { names: ["Write", "Shell", "Read"], label: "编辑了文件，运行了命令" },
    { names: ["Read", "Read"], label: "查看了内容" },
    { names: ["TeamCreate", "TeamDelete"], label: "操作已结束" },
    { names: ["ScheduleCreate", "Shell"], label: "运行了命令" },
  ])("summarizes completed actions without counts: $label", ({ names, label: expected }) => {
    render(
      names.map((name, index) =>
        part(name, {}, { id: `tool-${index}`, toolUseId: `call-${index}`, seq: index + 1 })
      )
    )
    expect(label()?.textContent).toBe(expected)
    expect(container.textContent).not.toMatch(/文件编辑|命令调用|工具查看|\d+ 次/)
    expect(container.querySelector("canvas, .shimmer")).toBeNull()
    click(expected)
    expect(container.querySelector('button[aria-expanded="true"]')).not.toBeNull()
  })

  it("switches to the completed summary only when the next message is text-only", () => {
    const command = part(
      "Shell",
      { command: "pnpm test" },
      { id: "tool", toolUseId: "call", messageId: "m1", status: "completed" }
    )
    const second = part(
      "Shell",
      { command: "pnpm lint" },
      { id: "tool-2", toolUseId: "call-2", messageId: "m1", seq: 2, status: "completed" }
    )
    const answer = {
      ...part("", {}, { id: "answer", seq: 3, messageId: "m2", type: "text" as const }),
      text: "已经检查完成",
    }
    render([command, second, answer], false, vi.fn(), false)
    expect(label()?.textContent).toBe("运行了命令")
  })

  it("waits for the next text-only message to finish before summarizing", () => {
    const command = part(
      "Shell",
      { command: "pnpm test" },
      { id: "tool", toolUseId: "call", messageId: "m1", status: "completed" }
    )
    const second = part(
      "Shell",
      { command: "pnpm lint" },
      { id: "tool-2", toolUseId: "call-2", messageId: "m1", seq: 2, status: "completed" }
    )
    const answer = {
      ...part("", {}, { id: "answer", seq: 3, messageId: "m2", type: "text" as const }),
      text: "正在完成",
      status: "running" as const,
    }
    render([command, second, answer], true, vi.fn(), false)
    expect(label()?.textContent).toBe("运行命令 · pnpm lint")
  })

  it("keeps the latest tool while the next message still calls tools", () => {
    const first = part(
      "Shell",
      { command: "pnpm test" },
      { id: "tool", toolUseId: "call", messageId: "m1", status: "completed" }
    )
    const second = part(
      "Shell",
      { command: "pnpm lint" },
      { id: "tool-2", toolUseId: "call-2", messageId: "m1", seq: 2, status: "completed" }
    )
    const narrative = {
      ...part("", {}, { id: "narrative", seq: 3, messageId: "m2", type: "text" as const }),
      text: "继续检查结果",
    }
    const next = part(
      "Read",
      { file_path: "result.txt" },
      { id: "next", toolUseId: "next-call", messageId: "m2", seq: 4 }
    )
    render([first, second, narrative, next], false, vi.fn(), false)
    expect(label()?.textContent).toBe("运行命令 · pnpm lint")
  })

  it("keeps the existing OCR status wording in the live group header", () => {
    render(
      [
        part("Read", { file_path: "a.png" }),
        part(
          "ImageToText",
          { image_path: "a.png" },
          {
            id: "ocr",
            toolUseId: "ocr",
            seq: 2,
            status: "running",
          }
        ),
      ],
      true,
      vi.fn(),
      false
    )
    expect(label()?.textContent).toBe("正在使用本地 OCR 识别文字")
    expect(container.textContent).not.toContain("正在正在")
  })

  it("shows the latest tool before the boundary and the summary after it without losing expansion", () => {
    const read = part("Read", { file_path: "README.md" })
    const command = part(
      "Shell",
      { command: "pnpm test" },
      { id: "cmd", toolUseId: "cmd", seq: 2, status: "running" }
    )
    const write = part(
      "Edit",
      { file_path: "src/app.ts" },
      {
        id: "edit",
        toolUseId: "edit",
        seq: 3,
        status: "pending",
        metadata: { toolProgress: { phase: "queued" } },
      }
    )
    render([read, command, write], true, vi.fn(), false)
    expect(label()?.textContent).toBe("编辑文件 · src/app.ts")
    const heading = click("编辑文件")
    expect(heading.querySelector('[role="status"]')).toBeNull()
    expect(label()?.classList.contains("shimmer")).toBe(true)
    expect(heading.querySelector("canvas")).toBeNull()
    const finishedCommand = { ...command, status: "completed" as const }
    const waitingWrite = {
      ...write,
      status: "running" as const,
      metadata: { toolProgress: { phase: "waiting_permission" } },
    }
    render([read, finishedCommand, waitingWrite], true, vi.fn(), false)
    expect(label()?.textContent).toBe("编辑文件 · src/app.ts")
    expect(heading.getAttribute("aria-expanded")).toBe("true")
    expect(heading.isConnected).toBe(true)
    render(
      [
        read,
        finishedCommand,
        { ...waitingWrite, metadata: { toolProgress: { phase: "running" } } },
      ],
      true,
      vi.fn(),
      false
    )
    expect(label()?.textContent).toBe("编辑文件 · src/app.ts")
    render([read, finishedCommand, { ...waitingWrite, status: "completed", metadata: {} }])
    expect(label()?.textContent).toBe("编辑了文件，运行了命令")
    expect(container.querySelector("canvas, .shimmer")).toBeNull()
    expect(heading.getAttribute("aria-expanded")).toBe("true")
  })

  it("uses the latest tool instead of an earlier preparing tool", () => {
    render(
      [
        part(
          "Write",
          { file_path: "a.ts" },
          { status: "running", metadata: { toolProgress: { phase: "preparing" } } }
        ),
        part(
          "Shell",
          { command: "pnpm test" },
          { id: "cmd", toolUseId: "cmd", seq: 2, status: "running" }
        ),
      ],
      true,
      vi.fn(),
      false
    )
    expect(label()?.textContent).toBe("运行命令 · pnpm test")
  })

  it("does not describe failed, unexecuted or uncertain operations as completed edits", () => {
    render([
      part("Edit", { file_path: "a.ts" }, { metadata: { executionState: "not_started" } }),
      part(
        "Shell",
        { command: "test" },
        { id: "failed", toolUseId: "failed", seq: 2, status: "failed" }
      ),
      part(
        "Write",
        { file_path: "b.ts" },
        { id: "unknown", toolUseId: "unknown", seq: 3, metadata: { executionState: "unknown" } }
      ),
    ])
    expect(label()?.textContent).toBe("操作已结束")
    expect(container.querySelector("canvas, .shimmer")).toBeNull()
  })

  it("keeps the latest tool label stable when only tool output changes", () => {
    document.documentElement.dataset.reducedMotion = "false"
    const read = part("Read", { file_path: "README.md" })
    const command = part(
      "Shell",
      { command: "pnpm test" },
      { id: "cmd", toolUseId: "cmd", seq: 2, status: "running" }
    )
    render([read, command], true, vi.fn(), false)
    expect(label()?.textContent).toBe("运行命令 · pnpm test")
    expect(container.querySelector("canvas")).toBeNull()
    render(
      [
        read,
        {
          ...command,
          output: "new output",
          updatedAt: 10,
          metadata: { toolProgress: { phase: "running", receivedChars: 4096 } },
        },
      ],
      true,
      vi.fn(),
      false
    )
    expect(label()?.textContent).toBe("运行命令 · pnpm test")
    expect(label()?.classList.contains("shimmer")).toBe(true)
    expect(container.querySelector("canvas")).toBeNull()
    render([read, { ...command, status: "completed" }], true, vi.fn(), false)
    expect(label()?.textContent).toBe("运行命令 · pnpm test")
    expect(label()?.classList.contains("shimmer")).toBe(false)
  })
})

describe("Read image previews", () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64")
  const pngResponse = (bytes: Buffer<ArrayBuffer>) => new Response(bytes, {
    headers: { "Content-Type": "image/png", "Content-Length": String(bytes.length) },
  })
  const response = () => pngResponse(png)
  const output = (path: string) => ({ content: [{ type: "image", source: { type: "file", path, mediaType: "image/png" } }] })
  const authorizations = (readPartImage: SidebarConnection["readPartImage"], readPart = vi.fn()) => {
    stubToolDetails(readPart, readPartImage)
    vi.stubGlobal("URL", { createObjectURL: vi.fn().mockReturnValue("blob:preview"), revokeObjectURL: vi.fn() })
  }
  const ids = (part: DesktopSessionPart) => ({ sessionID: part.sessionId, messageID: part.messageId, partID: part.id })

  it("uses the original call when a legacy result has a null body", async () => {
    const read = vi.fn().mockImplementation(response)
    authorizations(read)
    const call = part("Read", { file_path: "legacy.png" }, { output: output("C:/workspace/legacy.png") })
    const result = { ...call, id: "legacy-result", type: "tool_result", seq: 2, output: null } as DesktopSessionPart
    render([call, result])
    await act(async () => click("读取文件"))
    expect(read).toHaveBeenCalledWith(expect.objectContaining(ids(call)), expect.any(AbortSignal))
  })

  it("uses a successful legacy result for an attachment reference with no extension", async () => {
    const read = vi.fn().mockImplementation(response)
    authorizations(read)
    const call = part("Read", { file_path: "attachment://asset/photo" })
    const result = { ...call, id: "legacy-image-result", type: "tool_result", seq: 2, output: output("C:/workspace/photo") } as DesktopSessionPart
    render([call, result])
    await act(async () => click("读取文件"))
    expect(container.querySelector('img[alt="图片.png"]')).not.toBeNull()
    expect(read).toHaveBeenCalledWith(expect.objectContaining(ids(result)), expect.any(AbortSignal))
  })

  it.each([
    [{ file_path: "not-an-image.png" }, { content: [{ type: "text", text: "文本结果" }] }, "completed", "文本结果"],
    [{ file_path: "not-an-image.png", info_only: true }, output("C:/workspace/not-an-image.png"), "completed", "结果"],
    [{ file_path: "not-an-image.png" }, { ...output("C:/workspace/not-an-image.png"), isError: true }, "failed", "结果"],
  ] as const)("keeps non-image Read details visible (%j)", async (input, saved, status, text) => {
    const read = vi.fn()
    authorizations(read)
    render([part("Read", input, { output: saved, status })])
    await act(async () => {
      const details = container.querySelector<HTMLButtonElement>('[aria-label="查看读取结果"]')
      if (details) details.click()
      else click("读取文件")
    })
    expect(container.textContent).toContain(text)
    expect(container.querySelector("img")).toBeNull()
    expect(read).not.toHaveBeenCalled()
  })

  it("keeps the viewer authorized after collapse and row unmount while sharing the thumbnail read", async () => {
    const read = vi.fn().mockImplementation(response)
    authorizations(read)
    const first = part("Read", { file_path: "C:/Temp/first.png" }, { output: output("C:/Temp/first.png") })
    const second = { ...part("Read", { file_path: "second.png" }, { output: output("C:/Temp/second.png") }), id: "read-2", seq: 2 }
    render([first, second])
    expect(read).not.toHaveBeenCalled()
    click("查看了内容")
    await act(async () => click("first.png"))
    expect(read).toHaveBeenCalledWith(expect.objectContaining(ids(first)), expect.any(AbortSignal))
    expect(container.querySelector('img[alt="first.png"]')).not.toBeNull()
    await act(async () => click("second.png"))
    expect(container.querySelectorAll("img")).toHaveLength(2)
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="查看图片 first.png"]')!.click())
    expect(openReadImage).toHaveBeenCalledWith(expect.objectContaining({ kind: "tool-read", sessionId: first.sessionId }))
    expect(container.querySelector('output[aria-label="大图已加载"]')).not.toBeNull()
    expect(read).toHaveBeenCalledTimes(2)
    await act(async () => click("first.png"))
    expect(container.querySelector('img[alt="first.png"]')).toBeNull()
    expect(container.querySelector('output[aria-label="大图已加载"]')).not.toBeNull()
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()
    await act(async () => render([first, second], false, vi.fn(), true, false))
    expect(container.querySelector("img")).toBeNull()
    expect(container.querySelector('output[aria-label="大图已加载"]')).not.toBeNull()
    expect(read).toHaveBeenCalledTimes(2)
    await act(async () => readController.abort())
    expect(container.querySelector("img, output")).toBeNull()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:preview")
  })

  it("shows read failures and can retry", async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error("图片文件已不存在")).mockImplementation(response)
    authorizations(read)
    render([part("Read", { file_path: "missing.png" }, { output: output("C:/Temp/missing.png") })])
    await act(async () => click("读取文件"))
    expect(container.textContent).toContain("图片文件已不存在")
    await act(async () => click("重试"))
    expect(container.querySelector('img[alt="missing.png"]')).not.toBeNull()
  })

  it("re-reads and refreshes both consumers after the thumbnail fails to decode", async () => {
    const repaired = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAADklEQVR4nGP4DwYMEAoAU7oL9ZisIGcAAAAASUVORK5CYII=", "base64")
    const read = vi.fn().mockImplementationOnce(response).mockImplementation(() => pngResponse(repaired))
    authorizations(read)
    vi.mocked(URL.createObjectURL).mockReturnValueOnce("blob:before").mockReturnValueOnce("blob:repaired")
    render([part("Read", { file_path: "photo.png" }, { output: output("C:/Temp/photo.png") })])
    await act(async () => click("读取文件"))
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="查看图片 photo.png"]')!.click())
    const viewer = () => container.querySelector('output[aria-label="大图已加载"]')
    expect(viewer()?.textContent).toBe(String(png.length))
    expect(read).toHaveBeenCalledOnce()

    await act(async () => container.querySelector("img")!.dispatchEvent(new Event("error")))
    expect(container.textContent).toContain("图片无法显示")
    await act(async () => click("重试"))
    expect(read).toHaveBeenCalledTimes(2)
    expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:repaired")
    expect(viewer()?.textContent).toBe(String(repaired.length))
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:before")
  })

  it.each([
    { content: [{ type: "text", text: "new text".repeat(1000) }] },
    { content: [{ type: "text", text: "error".repeat(1000) }], isError: true },
    { content: [{ type: "text", text: "unknown".repeat(1000) }], executionState: "unknown" },
  ])("revokes an open image when its same-timestamp output summary changes", async (changedOutput) => {
    const read = vi.fn().mockImplementation(response)
    const raw = part("Read", { file_path: "photo.png" }, {
      output: { content: [{ type: "text", text: "old summary".repeat(1000) }, ...output("C:/Temp/photo.png").content] },
    })
    // Keep the changed detail read pending so only the observed summary can revoke the first image.
    const details = vi.fn().mockResolvedValueOnce(raw).mockResolvedValueOnce(raw)
      .mockReturnValue(new Promise(() => {}))
    authorizations(read, details)
    const summary = summarizePart(raw) as DesktopSessionPart
    render([summary])
    const expandDetails = () => container.querySelector<HTMLButtonElement>('[aria-label="查看读取结果"]')!.click()
    await act(async () => expandDetails())
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="查看图片 photo.png"]')!.click())
    expect(container.querySelector('output[aria-label="大图已加载"]')).not.toBeNull()
    await act(async () => render([structuredClone(summary)], false, vi.fn(), true, false))
    expect(container.querySelector('output[aria-label="大图已加载"]')).not.toBeNull()
    await act(async () => render([structuredClone(summary)]))
    await act(async () => expandDetails())
    expect(details).toHaveBeenCalledTimes(2)
    expect(container.querySelector('img[alt="photo.png"]')).not.toBeNull()
    const changed = summarizePart({ ...raw, output: changedOutput }) as DesktopSessionPart
    expect(changed.bodyView?.output).toBe("preview")
    expect(changed.updatedAt).toBe(summary.updatedAt)
    await act(async () => render([changed]))
    expect(container.querySelector('output[aria-label="大图已加载"]')).toBeNull()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:preview")
    expect(details).toHaveBeenCalledTimes(3)
    expect(read).toHaveBeenCalledOnce()
  })

  async function readWithViewer(record: DesktopSessionPart) {
    await import("@renderer/components/desktop/image-viewer/image-viewer")
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} })
    vi.stubGlobal("desktop", undefined)
    let urlNumber = 0
    vi.mocked(URL.createObjectURL).mockImplementation(() => `blob:current-${++urlNumber}`)
    const update = (part: DesktopSessionPart, hideViewer = false) => root.render(
      <TranscriptFixture parts={[part]} streaming={false} showToolSummary showTurn showViewer hideViewer={hideViewer} onOpenFile={vi.fn()} />
    )
    await act(async () => update(record))
    return update
  }

  async function downloadReadImage(name: string, expectedBytes: Uint8Array) {
    const open = container.querySelector<HTMLButtonElement>(`[aria-label="查看图片 ${name}"]`)
    expect(open).not.toBeNull()
    await act(async () => open!.click())
    await downloadOpenImage(name, expectedBytes)
  }

  async function downloadOpenImage(name: string, expectedBytes: Uint8Array) {
    const viewerImage = container.querySelector<HTMLImageElement>('[data-image-sheet] img')!
    expect(viewerImage?.alt).toBe(name)
    Object.defineProperties(viewerImage, { naturalWidth: { value: 2 }, naturalHeight: { value: 2 } })
    await act(async () => viewerImage.dispatchEvent(new Event("load")))

    let downloaded: { name: string; url: string } | undefined
    const anchor = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloaded = { name: this.download, url: this.getAttribute("href")! }
    })
    const download = container.querySelector<HTMLButtonElement>('button[aria-label="下载原图"]')!
    expect(download.disabled).toBe(false)
    vi.useFakeTimers()
    try {
      await act(async () => download.click())
      await act(async () => vi.advanceTimersByTimeAsync(1000))
    } finally {
      vi.useRealTimers()
      anchor.mockRestore()
    }
    const objectUrl = vi.mocked(URL.createObjectURL)
    expect(downloaded).toEqual({ name, url: objectUrl.mock.results.at(-1)?.value })
    const [blob] = objectUrl.mock.calls.at(-1)!
    expect(blob).toBeInstanceOf(Blob)
    const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
      const file = new FileReader()
      file.onload = () => resolve(file.result as ArrayBuffer)
      file.onerror = () => reject(file.error)
      file.readAsArrayBuffer(blob as Blob)
    })
    expect(Buffer.from(bytes)).toEqual(Buffer.from(expectedBytes))
  }

  const attachmentHash = createHash("sha256").update(png).digest("hex")
  const attachmentInput = { file_path: "attachment://att_image/misleading.txt" }
  const attachmentMeta = { id: "att_image", displayName: "结构图.png", sha256: attachmentHash,
    sizeBytes: png.length, status: "ready" as const, mediaType: "image/png" }
  function savedAttachmentRead() {
    const path = `C:/private/attachments/blobs/${attachmentHash.slice(0, 2)}/${attachmentHash}`
    return part("Read", attachmentInput, { output: { ...output(path), executionState: "completed",
      compactSummary: "Read completed: attachment://att_image/misleading.txt; image" } })
  }

  it.each(["metadata missing", "bytes changed"] as const)(
    "downloads a reopened historical Read under the fallback name when %s", async fail => {
      const second = Buffer.from(png)
      if (fail === "bytes changed") second[29] = second[29]! ^ 1
      const read = vi.fn<SidebarConnection["readPartImage"]>()
        .mockImplementationOnce(async () => response()).mockImplementation(async () => pngResponse(second))
      const getScoped = vi.fn().mockResolvedValueOnce(attachmentMeta)
      if (fail === "bytes changed") getScoped.mockResolvedValue(attachmentMeta)
      else getScoped.mockRejectedValue(new VykorApiError("not found", 404, null))
      authorizations(read)
      stubToolDetails(vi.fn(), read, { getScoped } as unknown as SidebarConnection["attachments"])
      const record = savedAttachmentRead()
      const update = await readWithViewer(record)
      const digest = vi.spyOn(crypto.subtle, "digest")
      try {
        await act(async () => {
          click("读取文件")
          await vi.waitFor(() => expect(digest).toHaveBeenCalledOnce())
          await digest.mock.results[0]?.value
        })
        const open = container.querySelector<HTMLButtonElement>('[aria-label="查看图片 结构图.png"]')!
        await act(async () => open.click())
        expect(container.querySelector('[data-image-sheet] img')?.getAttribute("alt")).toBe("结构图.png")
        await act(async () => click("读取文件"))
        await act(async () => update(record, true))
        expect(container.querySelector("img")).toBeNull()
        await act(async () => {
          update(record)
        })
        if (fail === "bytes changed") await act(async () => {
          await vi.waitFor(() => expect(digest).toHaveBeenCalledTimes(2))
          await digest.mock.results[1]?.value
        })
      } finally {
        digest.mockRestore()
      }
      expect(read).toHaveBeenCalledTimes(2)
      expect(getScoped).toHaveBeenCalledTimes(2)
      await downloadOpenImage("图片.png", second)
    }
  )

  it("discards legacy Read bytes after a 401 before the session stream reports revocation", async () => {
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL = vi.fn(() => "blob:revoked")
      static revokeObjectURL = vi.fn()
    })
    const endpoint = "/sessions/s1/messages/m1/parts/tool-1/image"
    const fetchFixture = vi.fn<typeof fetch>(async input => {
      switch (new URL(String(input)).pathname) {
        case "/capabilities":
          return Response.json({ serverVersion: "fixture", protocol: { version: CURRENT_PROTOCOL_VERSION },
            features: { scopedSessionReads: 3, ordinarySessionPrompt: 3 } })
        case endpoint:
          return response()
        case "/sessions/s1/attachments/att_image":
          expect(readController.signal.aborted).toBe(false)
          return Response.json({ error: "ordinary access revoked" }, { status: 401 })
        default:
          throw new Error("unexpected SDK request")
      }
    })
    const query = new SidebarQuery(fetchFixture)
    detailConnection = query.connect({ baseUrl: "http://127.0.0.1:4310", token: "vks1_" + "a".repeat(64) })
    render([savedAttachmentRead()])
    await act(async () => click("读取文件"))
    expect(fetchFixture.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/capabilities", endpoint, "/sessions/s1/attachments/att_image",
    ])
    expect(readController.signal.aborted).toBe(false)
    expect(container.querySelector("img")).toBeNull()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    expect(container.textContent).toContain("图片来源已失效")
  })

  it("downloads the current Read image under its current name when only the input needed details", async () => {
    const secondPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAADklEQVR4nGP4DwYMEAoAU7oL9ZisIGcAAAAASUVORK5CYII=", "base64")
    const first = part("Read", { file_path: "first.png", extra: "x".repeat(5000) }, { output: output("C:/Temp/first.png") })
    const current = { ...first, output: output("C:/Temp/second.png") }
    const details = vi.fn().mockResolvedValue(first)
    const read = vi.fn().mockImplementationOnce(response).mockImplementation(() => pngResponse(secondPng))
    authorizations(read, details)
    const originalView = summarizePart(first) as DesktopSessionPart
    const currentView = summarizePart(current) as DesktopSessionPart
    expect(originalView.bodyView).toEqual({ input: "preview", output: "full" })
    expect(currentView.updatedAt).toBe(originalView.updatedAt)
    const update = await readWithViewer(originalView)
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="查看读取结果"]')!.click())
    expect(container.querySelector('img[alt="first.png"]')).not.toBeNull()
    await act(async () => update(currentView))
    expect(container.querySelector('img[alt="first.png"]')).toBeNull()
    expect(details).toHaveBeenCalledOnce()
    await downloadReadImage("second.png", secondPng)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it.each([
    ["saved name", "结构图.png"],
    ["verified historical metadata", "结构图.png"],
    ["missing historical metadata", "图片.png"],
    ["mismatched historical bytes", "图片.png"],
  ] as const)("downloads an attachment Read with %s", async (history, name) => {
    const hash = createHash("sha256").update(png).digest("hex")
    const input = { file_path: "attachment://att_image/misleading.txt" }
    const storedPath = `C:/private/attachments/blobs/${hash.slice(0, 2)}/${hash}`
    const result = {
      content: [{ type: "image", source: { type: "file", path: storedPath, mediaType: "image/png", sizeBytes: png.length } }],
      executionState: "completed",
      compactSummary: history === "saved name" ? "Read completed: attachment://att_image/%E7%BB%93%E6%9E%84%E5%9B%BE.png; image"
        : "Read completed: attachment://att_image/misleading.txt; image",
      ...(history === "saved name" ? { metadata: { attachmentReadImage: { assetId: "att_image", displayName: "结构图.png" } } } : {}),
    }
    const served = Buffer.from(png)
    if (history === "mismatched historical bytes") served[29] = served[29]! ^ 1
    const getScoped = vi.fn(async () => {
      if (history === "missing historical metadata") throw new Error("unavailable")
      return { id: "att_image", displayName: "结构图.png", sha256: hash, sizeBytes: png.length, status: "ready", mediaType: "image/png" }
    })
    const read = vi.fn(async () => pngResponse(served))
    authorizations(read)
    stubToolDetails(vi.fn(), read, { getScoped } as unknown as SidebarConnection["attachments"])
    const record = summarizePart(part("Read", input, { output: result })) as DesktopSessionPart
    await readWithViewer(record)
    const digest = vi.spyOn(crypto.subtle, "digest")
    try {
      await act(async () => {
        click("读取文件")
        if (history === "verified historical metadata" || history === "mismatched historical bytes") {
          await vi.waitFor(() => expect(digest).toHaveBeenCalledOnce())
          await digest.mock.results[0]?.value
        }
      })
    } finally {
      digest.mockRestore()
    }
    await downloadReadImage(name, served)
    if (history === "saved name") expect(getScoped).not.toHaveBeenCalled()
    else expect(getScoped).toHaveBeenCalledExactlyOnceWith({ assetID: "att_image", sessionID: "s1" }, { signal: expect.any(AbortSignal) })
    expect(read).toHaveBeenCalledOnce()
  })

  it("shows a local upgrade message for a daemon without Read images", async () => {
    const read = vi.fn().mockRejectedValue(new VykorApiError("unsupported", 426, null))
    authorizations(read)
    render([part("Read", { file_path: "old.png" }, { output: output("C:/Temp/old.png") })])
    await act(async () => click("读取文件"))
    expect(container.querySelector('[role="status"]')?.textContent).toContain("请更新 daemon")
    expect(container.querySelector("img")).toBeNull()
  })

  it("ignores a response after collapse", async () => {
    let resolvePreview!: (value: Response) => void
    const read = vi.fn().mockReturnValue(new Promise(resolve => { resolvePreview = resolve }))
    authorizations(read)
    render([part("Read", { file_path: "late.png" }, { output: output("C:/Temp/late.png") })])
    await act(async () => click("读取文件"))
    expect(read).toHaveBeenCalledTimes(1)
    await act(async () => click("读取文件"))
    await act(async () => resolvePreview(response()))
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    expect(container.querySelector("img")).toBeNull()
  })

  it("keeps the expanded wait state when an image Read completes", async () => {
    const read = vi.fn().mockImplementation(response)
    authorizations(read)
    const call = part("Read", { file_path: "waiting.png" }, { status: "running" })
    render([call])
    click("读取文件")
    expect(container.textContent).toContain("等待图片读取完成")
    expect(read).not.toHaveBeenCalled()
    await act(async () => render([{ ...call, status: "completed", output: output("C:/Temp/waiting.png") }]))
    expect(container.querySelector('img[alt="waiting.png"]')).not.toBeNull()
  })
})

describe("tool parameter and result display", () => {
  it("keeps preview semantics when a separate legacy Plugin UI result has null output", async () => {
    const full = { ...pluginSource, output: "CANONICAL_PLUGIN_BODY" }
    const getMessagePart = vi.fn().mockResolvedValue(full)
    stubToolDetails(getMessagePart)
    render([{ ...pluginSource, output: "PLUGIN_PREVIEW", bodyView: { input: "unavailable", output: "preview" } }, { ...pluginSource, id: "legacy-result", seq: 2, type: "tool_result", output: null, metadata: {} }])
    expect(container.textContent).toContain("结果预览")
    const details = container.querySelector("details")!
    await act(async () => { details.open = true; details.dispatchEvent(new Event("toggle")); })
    expect(container.textContent).toContain("CANONICAL_PLUGIN_BODY")
    expect(getMessagePart).toHaveBeenCalledTimes(1)
  })
  it("reads only canonical bodies while live status and metadata stay owned by the current part", async () => {
    const source = part("Write", {}, { status: "failed", isError: true, metadata: { fact: "CURRENT_FACT" }, bodyView: { input: "preview", output: "unavailable" } })
    const getMessagePart = vi.fn().mockResolvedValue({ ...source, status: "completed", isError: false, metadata: { fact: "OLD_FACT" }, input: { content: "CANONICAL_BODY" }, output: "CANONICAL_OUTPUT" })
    stubToolDetails(getMessagePart)
    function Probe() {
      const detail = useToolDetails(source, undefined, true)
      return <p>{detail.call.status} {String(detail.call.isError)} {String(detail.call.metadata.fact)} {String(detail.call.input?.content ?? "")} {String(detail.call.output ?? "")}</p>
    }
    await act(async () => { root.render(<TranscriptAccess.Provider value={scopeFor(source.sessionId)}><Probe /></TranscriptAccess.Provider>) })
    expect(container.textContent).toContain("failed true CURRENT_FACT")
    expect(container.textContent).toContain("CANONICAL_BODY")
    expect(container.textContent).toContain("CANONICAL_OUTPUT")
    expect(container.textContent).not.toContain("OLD_FACT")
  })
  it("keeps the existing Agent task button linked after summarizing a legal long description", () => {
    const description = "a".repeat(5000)
    const summary = summarizePart(part("Agent", { description }, { output: { content: [{ type: "text", text: JSON.stringify({ kind: "job", action: "created", jobKind: "agent", jobId: "task-real", label: description }) }] } }) as any) as DesktopSessionPart
    const openAgents = vi.fn()
    act(() => root.render(<TooltipProvider><AssistantMessage parts={[summary]} tasks={[{ id: "task-real", sessionId: "s1", childSessionId: "child-real", type: "agent", status: "running", description, cwd: "/repo", metadata: {}, createdAt: 1, updatedAt: 1 }]} streaming={false} onOpenAgents={openAgents} onOpenFile={vi.fn()} canOpenReview={false} onOpenReview={vi.fn()} onOpenTerminal={vi.fn()} /></TooltipProvider>))
    const button = container.querySelector<HTMLButtonElement>("[data-agent-activity]")!
    expect(button.disabled).toBe(false)
    act(() => button.click())
    expect(openAgents).toHaveBeenCalledWith("task-real")
    expect(container.textContent).toContain("运行中")
  })
  it("uses the retained ImageGeneration ratio for its placeholder and generated gallery", () => {
    const summary = summarizePart(part("ImageGeneration", { prompt: "p".repeat(5000), ratio: "16:9" }, { status: "running", metadata: { hostImageGeneration: true } }) as any) as DesktopSessionPart
    render([summary], true)
    expect(container.querySelector('[data-image-ratio="16:9"]')).not.toBeNull()
    const attachment: DesktopSessionPart = { id: "image", sessionId: "s1", messageId: "m1", seq: 2, type: "attachment", status: "completed", assetId: "image-asset", intent: "tool_resource", displayName: "image.png", mediaType: "image/png", sizeBytes: 1, metadata: { source: "image_generation", toolUseId: summary.toolUseId, hostImageGeneration: true }, createdAt: 1, updatedAt: 2 }
    expect(buildAssistantContent([{ ...summary, status: "completed" }, attachment]).find(unit => unit.type === "image_generation")).toMatchObject({ ratio: "16:9", parts: [attachment] })
  })
  it.each(["plugin", "image"] as const)("states unavailable %s detail without disguising the remaining preview", async kind => {
    const getMessagePart = vi.fn().mockRejectedValue(new Error("404 unavailable"))
    stubToolDetails(getMessagePart)
    const preview = kind === "plugin" ? { ...pluginSource, output: "REMAINING_PREVIEW", bodyView: { input: "unavailable", output: "preview" } } as DesktopSessionPart
      : part("ImageGeneration", {}, { status: "failed", metadata: { hostImageGeneration: true }, output: "REMAINING_PREVIEW", bodyView: { input: "full", output: "preview" } })
    render([preview])
    const details = container.querySelector("details")!
    await act(async () => { details.open = true; details.dispatchEvent(new Event("toggle")); })
    expect(container.textContent).toContain("完整详情不可用")
    expect(container.textContent).toContain("REMAINING_PREVIEW")
    expect(getMessagePart).toHaveBeenCalledTimes(1)
  })
  it.each(["session", "part"] as const)("ignores a late detail after a %s identity switch", async changed => {
    let resolveOld!: (value: DesktopSessionPart) => void
    const full = part("Write", { content: "OLD_SCOPE_BODY" })
    const next = { ...full, sessionId: changed === "session" ? "s2" : full.sessionId, id: changed === "part" ? "part-2" : full.id, input: { content: "NEW_SCOPE_BODY" } }
    const getMessagePart = vi.fn().mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve })).mockResolvedValueOnce(next)
    stubToolDetails(getMessagePart)
    const preview = { ...full, input: { file_path: "a.ts" }, bodyView: { input: "preview", output: "unavailable" } } as DesktopSessionPart
    render([preview]); click("写入")
    await act(async () => { render([{ ...next, input: preview.input, bodyView: preview.bodyView }]); })
    if (changed === "part") await act(async () => { click("写入"); })
    await act(async () => { resolveOld(full); })
    expect(container.textContent).toContain("NEW_SCOPE_BODY")
    expect(container.textContent).not.toContain("OLD_SCOPE_BODY")
  })
  it("ignores a late response after the detail is unmounted and reopened", async () => {
    let resolveOld!: (value: DesktopSessionPart) => void
    const full = part("Write", { content: "UNMOUNTED_BODY" })
    const getMessagePart = vi.fn().mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve })).mockResolvedValueOnce({ ...full, input: { content: "REOPENED_BODY" } })
    stubToolDetails(getMessagePart)
    const preview = { ...full, input: { file_path: "a.ts" }, bodyView: { input: "preview", output: "unavailable" } } as DesktopSessionPart
    render([preview]); click("写入")
    render([])
    render([preview])
    await act(async () => { click("写入"); resolveOld(full); })
    expect(container.textContent).toContain("REOPENED_BODY")
    expect(container.textContent).not.toContain("UNMOUNTED_BODY")
  })
  it("marks Plugin UI result text as preview and reads the canonical body only on expansion", async () => {
    const full = { ...pluginSource, output: { content: [{ type: "text", text: "PLUGIN_FULL_BODY" }] } }
    const getMessagePart = vi.fn().mockResolvedValue(full)
    stubToolDetails(getMessagePart)
    render([{ ...pluginSource, output: { content: [{ type: "text", text: "PLUGIN_PREVIEW" }] }, bodyView: { input: "unavailable", output: "preview" } }])
    expect(container.textContent).toContain("结果预览")
    expect(getMessagePart).not.toHaveBeenCalled()
    const details = container.querySelector("details")!
    expect(details).not.toBeNull()
    await act(async () => { details.open = true; details.dispatchEvent(new Event("toggle")); })
    expect(container.textContent).toContain("PLUGIN_FULL_BODY")
    expect(getMessagePart).toHaveBeenCalledWith({ sessionID: "session", messageID: "message", partID: "part" }, expect.any(AbortSignal))
  })
  it("marks previewed image failure output and reads it only when its existing details open", async () => {
    const full = part("ImageGeneration", { ratio: "16:9" }, { status: "failed", metadata: { hostImageGeneration: true }, output: "IMAGE_COMPLETE_ERROR" })
    const getMessagePart = vi.fn().mockResolvedValue(full)
    stubToolDetails(getMessagePart)
    render([{ ...full, output: "IMAGE_PREVIEW", bodyView: { input: "full", output: "preview" } }])
    expect(container.textContent).toContain("预览")
    expect(getMessagePart).not.toHaveBeenCalled()
    const details = container.querySelector("details")!
    await act(async () => { details.open = true; details.dispatchEvent(new Event("toggle")); })
    expect(container.textContent).toContain("IMAGE_COMPLETE_ERROR")
    expect(getMessagePart).toHaveBeenCalledTimes(1)
  })
  it.each(["completed", "failed"] as const)("invalidates loaded details for a same-timestamp %s result", async status => {
    const running = part("Write", { content: "FULL_INPUT" }, { status: "running", output: undefined })
    const finished = { ...running, status, isError: status === "failed", output: { content: [{ type: "text", text: "NEW_TERMINAL_RESULT" }] } }
    const getMessagePart = vi.fn().mockResolvedValueOnce(running).mockResolvedValueOnce(finished)
    stubToolDetails(getMessagePart)
    const summary = { ...running, input: { file_path: "a.ts" }, bodyView: { input: "preview", output: "unavailable" } } as DesktopSessionPart
    render([summary])
    await act(async () => { click("写入"); })
    expect(container.textContent).toContain("FULL_INPUT")
    await act(async () => { render([{ ...finished, input: summary.input, bodyView: { input: "preview", output: "full" } } as DesktopSessionPart]); })
    expect(container.textContent).toContain("NEW_TERMINAL_RESULT")
    expect(getMessagePart).toHaveBeenCalledTimes(2)
  })
  it("discards a late running result when completion shares its timestamp", async () => {
    let resolveRunning!: (part: DesktopSessionPart) => void
    const running = part("Write", { content: "STALE_RUNNING" }, { status: "running", output: undefined })
    const completed = { ...running, status: "completed" as const, input: { content: "CURRENT_INPUT" }, output: "CURRENT_RESULT" }
    const getMessagePart = vi.fn().mockReturnValueOnce(new Promise(resolve => { resolveRunning = resolve })).mockResolvedValueOnce(completed)
    stubToolDetails(getMessagePart)
    const summary = { ...running, input: { file_path: "a.ts" }, bodyView: { input: "preview", output: "unavailable" } } as DesktopSessionPart
    render([summary]); click("写入")
    await act(async () => { render([{ ...completed, input: summary.input, bodyView: { input: "preview", output: "full" } } as DesktopSessionPart]); })
    await act(async () => { resolveRunning(running); })
    expect(container.textContent).toContain("CURRENT_RESULT")
    expect(container.textContent).not.toContain("STALE_RUNNING")
  })
  it("states bounded executed file identities without claiming the shown count is the total", () => {
    render([part("ApplyPatch", {}, { bodyView: { input: "preview", output: "full" }, output: { content: [{ type: "text", text: "applied" }] }, metadata: { executionState: "completed", changedFiles: { files: [{ path: "a.ts", operation: "update" }], fileCount: 40, truncated: true } } } as any)])
    expect(container.textContent).toContain("工具文件列表仅显示 1 / 40 个文件")
    expect(container.textContent).toContain("a.ts")
  })
  it("loads full previewed arguments only after expansion and states unavailable detail", async () => {
    const getMessagePart = vi.fn().mockResolvedValue(part("Write", { content: "FULL_WRITE_BODY" }));
    stubToolDetails(getMessagePart);
    render([part("Write", { file_path: "sample.ts" }, { bodyView: { input: "preview", output: "unavailable" } } as any)]);
    expect(getMessagePart).not.toHaveBeenCalled();
    await act(async () => { click("写入"); });
    expect(container.textContent).toContain("FULL_WRITE_BODY");
    expect(getMessagePart).toHaveBeenCalledWith({ sessionID: "s1", messageID: "m1", partID: "tool-1" }, expect.any(AbortSignal));
    getMessagePart.mockRejectedValue(new Error("expired"));
    click("写入");
    await act(async () => { click("写入"); });
    expect(container.textContent).toContain("完整详情不可用");
    expect(container.textContent).not.toContain("FULL_WRITE_BODY");
    vi.unstubAllGlobals();
  });
  it("ignores an older detail request after switching the expanded part's revision", async () => {
    let resolveOld!: (value: DesktopSessionPart) => void
    const older = new Promise<DesktopSessionPart>(resolve => { resolveOld = resolve })
    const getMessagePart = vi.fn().mockReturnValueOnce(older).mockResolvedValueOnce(part("Write", { content: "CURRENT_FULL_BODY" }, { updatedAt: 3 }))
    stubToolDetails(getMessagePart)
    const summary = part("Write", { file_path: "sample.ts" }, { bodyView: { input: "preview", output: "unavailable" } } as any)
    render([summary])
    click("写入")
    await act(async () => { render([{ ...summary, updatedAt: 3 }]); })
    expect(container.textContent).toContain("CURRENT_FULL_BODY")
    await act(async () => { resolveOld(part("Write", { content: "STALE_FULL_BODY" })); })
    expect(container.textContent).not.toContain("STALE_FULL_BODY")
    expect(container.textContent).toContain("CURRENT_FULL_BODY")
  })
  it("keeps permission feedback visible without a redundant running label in production", () => {
    vi.stubEnv("DEV", false)
    render([
      part(
        "Shell",
        { command: "first" },
        { status: "running", metadata: { toolProgress: { phase: "waiting_permission" } } }
      ),
    ])
    expect(container.textContent).toContain("等待你的确认")
    render([
      part(
        "Shell",
        { command: "first" },
        { status: "running", metadata: { toolProgress: { phase: "running" } } }
      ),
    ])
    expect(container.textContent).not.toContain("正在执行工具")
  })
  it.each([true, false])(
    "shows diagnostic tool states only in dev=%s while preserving raw results",
    (dev) => {
      vi.stubEnv("DEV", dev)
      render([
        part(
          "Shell",
          { command: "exit 1" },
          { status: "failed", isError: true, output: "exit code 1" }
        ),
      ])
      expect(container.textContent).not.toContain("失败")
      expect(Boolean(container.querySelector('[data-tool-diagnostic][aria-label="失败"]'))).toBe(
        dev
      )
      expect(container.querySelector(".text-destructive")).toBeNull()
      if (dev) {
        const dot = container.querySelector<HTMLElement>("[data-tool-diagnostic]")!
        expect(dot.textContent).toBe("")
        expect(dot.title).toBe("失败")
      }
      click("运行命令")
      expect(container.textContent).toContain("exit code 1")
      render([
        part("Shell", { command: "first" }, { status: "failed", isError: true }),
        part(
          "Shell",
          { command: "second" },
          {
            id: "second",
            toolUseId: "second",
            seq: 2,
            status: "running",
            metadata: { executionState: "unknown" },
          }
        ),
      ])
      expect(container.textContent).not.toContain("次失败")
      expect(container.textContent).not.toContain("结果不确定")
      expect(Boolean(container.querySelector("[data-tool-diagnostic]"))).toBe(dev)
      expect(container.querySelector(".shimmer")).toBeNull()
      click("操作已结束")
      expect(container.textContent).not.toContain("结果不确定")
      expect(
        Boolean(container.querySelector('[data-tool-diagnostic][aria-label*="结果不确定"]'))
      ).toBe(dev)
      render([
        part(
          "Shell",
          {},
          {
            id: "invalid",
            toolUseId: "invalid",
            status: "failed",
            isError: true,
            metadata: { toolInputError: { reason: "invalid_json" } },
            output: "Invalid JSON",
          }
        ),
      ])
      expect(container.textContent).not.toContain("参数解析失败")
      click("运行命令")
      expect(container.textContent?.includes("参数解析失败")).toBe(dev)
      expect(container.textContent).toContain("Invalid JSON")
    }
  )
  it("shows the first executing tool directly without a one-tool group", () => {
    render([part("Shell", { command: "npm run test" }, { status: "running" })], true)
    expect(container.textContent).toContain("运行命令")
    expect(container.textContent).toContain("npm run test")
    expect(container.textContent).not.toContain("命令调用 1 次")
    expect(container.querySelectorAll("button[aria-expanded]")).toHaveLength(1)
  })

  it("promotes consecutive tools into a group while preserving an opened first tool", () => {
    const first = part("Shell", { command: "npm run test" }, { status: "running" })
    const second = part(
      "Read",
      { file_path: "result.txt" },
      { id: "tool-2", toolUseId: "call-2", seq: 2 }
    )
    render([first], true)
    const firstButton = click("运行命令")
    render([first, second], true)
    const heading = container.querySelector('section[aria-label="工具活动组"] button[aria-expanded]')
    expect(heading?.getAttribute("aria-expanded")).toBe("true")
    expect(firstButton.isConnected).toBe(true)
    expect(firstButton.getAttribute("aria-expanded")).toBe("true")
    expect(container.querySelector("pre")?.textContent).toContain("npm run test")
    expect(container.textContent).toContain("已读取")
  })

  it("collapses a new consecutive group when the first tool was not opened", () => {
    const first = part("Shell", { command: "first" }, { status: "running" })
    render([first], true)
    expect(container.textContent).toContain("运行命令")
    render(
      [
        first,
        { ...first, id: "tool-2", toolUseId: "call-2", seq: 2, input: { command: "second" } },
      ],
      true,
      vi.fn(),
      false
    )
    expect(container.querySelectorAll("button[aria-expanded]")).toHaveLength(1)
    expect(container.querySelector("button[aria-expanded]")?.getAttribute("aria-expanded")).toBe(
      "false"
    )
    expect(groupLabel()?.textContent).toBe("运行命令 · second")
    expect(container.textContent).not.toContain("命令调用")
  })

  it("keeps calls separated by narrative as independent tool rows", () => {
    render([
      part("Shell", { command: "first" }),
      part(
        "",
        {},
        { id: "narrative", seq: 2, type: "text", toolUseId: undefined, text: "接着检查结果" }
      ),
      part("Read", { file_path: "result.txt" }, { id: "tool-2", seq: 3, toolUseId: "call-2" }),
    ])
    expect(container.textContent).toContain("接着检查结果")
    expect(container.textContent).toContain("运行命令")
    expect(container.textContent).toContain("已读取")
    expect(container.textContent).not.toMatch(/命令调用|工具查看/)
    expect(container.querySelectorAll("button[aria-expanded]")).toHaveLength(2)
  })
  it.each([
    ["Agent", "调用子智能体"],
    ["ImageGeneration", "生成图片"],
    ["BackgroundShellCreate", "创建后台终端"],
    ["ImageToText", "识别图片文字"],
  ])("shows %s generation as a compact non-expandable status", (toolName, actionName) => {
    render([
      part(
        toolName,
        {},
        {
          id: "ui-tool-generation:r:g:1:0",
          input: undefined,
          toolUseId: undefined,
          status: "running",
          metadata: {
            uiToolGeneration: true,
            toolProgress: {
              phase: "generating",
              receivedChars: 100,
              executionState: "not_started",
            },
          },
        }
      ),
    ])
    expect(container.textContent).toContain(actionName)
    expect(container.textContent).not.toContain(toolName)
    expect(container.textContent).not.toContain("准备中")
    expect(container.textContent).not.toMatch(/生成参数|100|字符/)
    expect(container.textContent).not.toContain("未执行")
    expect(container.textContent).not.toMatch(/文件编辑|工具查看|命令调用/)
    expect(container.querySelector("button[aria-expanded]")).toBeNull()
    expect(
      container.querySelector('[role="img"][aria-label="正在生成工具参数，尚未开始执行"]')
    ).not.toBeNull()
  })

  it("shows a generating Write once without repeated status or empty detail panels", () => {
    render([
      part(
        "Write",
        {},
        {
          id: "ui-tool-generation:r:g:1:0",
          input: undefined,
          toolUseId: undefined,
          status: "running",
          metadata: {
            uiToolGeneration: true,
            toolProgress: {
              phase: "generating",
              receivedChars: 9337,
              executionState: "not_started",
            },
          },
        }
      ),
    ])
    expect(container.textContent).toContain("写入文件")
    expect(container.textContent).not.toContain("准备中")
    expect(container.textContent).not.toMatch(/Write|生成参数|9,337|字符/)
    expect(container.textContent).not.toContain("未执行")
    expect(container.textContent).not.toMatch(/文件编辑|工具查看|命令调用/)
    expect(container.textContent).not.toContain("参数尚未完整")
    expect(container.textContent).not.toContain("工具尚未执行")
    expect(container.textContent).not.toContain("等待工具返回结果")
    expect(container.querySelector("button[aria-expanded]")).toBeNull()
    expect(container.querySelector("pre")).toBeNull()
    const group = container.querySelector("section")
    expect(group).not.toBeNull()
    expect(group!.getAttribute("aria-label")).toBe("工具活动组")
    expect(group!.textContent).toContain("写入文件")
  })

  it("reveals the complete target and received count on keyboard focus without a details button", async () => {
    render([part("Write", {}, {
      id: "ui-tool-generation:r:g:1:0", input: undefined, toolUseId: undefined, status: "running",
      metadata: { uiToolGeneration: true, toolProgress: {
        phase: "generating", filePath: "C:/a/long/workspace/path/fixture/index.html", receivedChars: 9337, executionState: "not_started",
      } },
    })])
    const row = container.querySelector<HTMLElement>('[data-slot="tooltip-trigger"][tabindex="0"]')!
    expect(row).not.toBeNull()
    expect(row.textContent).toContain("index.html")
    expect(row.textContent).toContain("fixture/index.html")
    expect(row.textContent).not.toContain("C:/a/long/workspace/path")
    expect(row.textContent).not.toMatch(/9337|字符|生成参数|准备中/)
    expect(row.querySelectorAll('[aria-label="正在生成文件内容，尚未开始执行"]')).toHaveLength(1)
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }))
      row.focus()
    })
    expect(document.activeElement).toBe(row)
    const tooltip = document.querySelector('[role="tooltip"]')
    expect(tooltip?.textContent).toContain("C:/a/long/workspace/path/fixture/index.html")
    expect(tooltip?.textContent).toContain("已接收 9337 字符；尚未开始执行")
    expect(row.getAttribute("aria-describedby")).toBe(tooltip?.id)
    expect(container.querySelector("pre")).toBeNull()
    expect(container.querySelector("button[aria-expanded]")).toBeNull()
  })

  it("keeps completed Read and generating Write in one collapsible tool group", () => {
    render([
      part("Read", { file_path: "source.html" }, { output: "file content" }),
      part(
        "Write",
        {},
        {
          id: "ui-tool-generation:r:g:1:0",
          seq: 2,
          input: undefined,
          toolUseId: undefined,
          status: "running",
          metadata: {
            uiToolGeneration: true,
            toolProgress: {
              phase: "generating",
              receivedChars: 9337,
              filePath: "C:/fixture/index.html",
              executionState: "not_started",
            },
          },
        }
      ),
    ], false, vi.fn(), false)
    const group = container.querySelector("section")
    expect(group).not.toBeNull()
    expect(group!.textContent).toContain("写入文件")
    expect(group!.getAttribute("aria-label")).toBe("工具活动组")
    const heading = group!.querySelector<HTMLButtonElement>("button[aria-expanded]")
    expect(heading?.getAttribute("aria-expanded")).toBe("false")
    expect(heading?.textContent).toContain("写入文件")
    expect(heading?.getAttribute("aria-describedby")).toBeTruthy()
    expect(heading?.textContent).not.toMatch(/9337|字符|生成参数|准备中/)
    expect(heading?.textContent).not.toMatch(/文件编辑|工具调用 2 次/)
    expect(group!.querySelectorAll("pre")).toHaveLength(0)
    act(() => heading!.click())
    const read = group!.querySelector<HTMLButtonElement>('[aria-label="查看读取结果"]')
    expect(read).not.toBeNull()
    expect(group!.textContent).toContain("写入文件")
    expect(group!.textContent).not.toMatch(/准备中|9337|字符|生成参数/)
    expect(heading?.textContent).not.toContain("index.html")
    expect(group!.textContent?.match(/index.html/g)).toHaveLength(1)
    expect(group!.querySelectorAll('[aria-label="正在生成文件内容，尚未开始执行"]')).toHaveLength(1)
    expect(group!.textContent).not.toMatch(/Write|生成参数|100|字符/)
    expect(
      [...group!.querySelectorAll("button[aria-expanded]")]
        .filter((button) => button !== heading)
        .some((button) => button.textContent?.includes("写入文件"))
    ).toBe(false)
    expect(group!.querySelectorAll("pre")).toHaveLength(0)
    act(() => read!.click())
    expect(group!.textContent).toContain("file content")
    expect(group!.querySelectorAll("pre")).toHaveLength(2)
  })

  it("names an all-generating group without counting unsubmitted calls", () => {
    const generated = part(
      "Write",
      {},
      {
        id: "ui-tool-generation:r:g:1:0",
        input: undefined,
        toolUseId: undefined,
        status: "running",
        metadata: {
          uiToolGeneration: true,
          toolProgress: { phase: "generating", receivedChars: 10, executionState: "not_started" },
        },
      }
    )
    render(
      [
        generated,
        { ...generated, id: "ui-tool-generation:r:g:1:1", seq: 2, toolName: "Read" },
      ],
      false,
      vi.fn(),
      false
    )
    const group = container.querySelector('section[aria-label="工具活动组"]')
    expect(group).not.toBeNull()
    const heading = group!.querySelector<HTMLButtonElement>("button[aria-expanded]")
    expect(heading?.textContent).toContain("读取文件")
    expect(heading?.textContent).not.toMatch(/Write|Read|生成参数|字符/)
    expect(heading?.textContent).not.toMatch(/工具调用|工具查看|文件编辑/)
    act(() => heading!.click())
    expect(
      group!.querySelectorAll('[role="img"][aria-label="正在生成文件内容，尚未开始执行"]')
    ).toHaveLength(1)
    expect(group!.querySelectorAll('[role="img"][aria-label="正在生成工具参数，尚未开始执行"]')).toHaveLength(1)
    expect(group!.querySelectorAll("button[aria-expanded]")).toHaveLength(1)
    expect(group!.querySelector("pre")).toBeNull()
  })

  it("keeps permission feedback on a single tool row and ignores stale terminal progress", () => {
    render([
      part(
        "Write",
        { file_path: "a.ts" },
        { status: "running", metadata: { toolProgress: { phase: "waiting_permission" } } }
      ),
    ])
    expect(container.textContent).toContain("等待你的确认")
    render([
      part(
        "Write",
        { file_path: "a.ts" },
        { status: "failed", metadata: { toolProgress: { phase: "running" } } }
      ),
    ])
    expect(container.textContent).not.toContain("正在执行工具")
    expect(container.querySelector(".shimmer")).toBeNull()
  })
  it("keeps a returned tool visible without pretending it is still executing", () => {
    render([
      part(
        "Write",
        { file_path: "a.ts" },
        {
          status: "running",
          metadata: { toolProgress: { phase: "completed", executionState: "completed" } },
        }
      ),
    ])
    expect(container.textContent).toContain("工具已返回，等待本轮结果")
    expect(container.querySelector(".shimmer")).toBeNull()
  })
  it("shows a background command directly without claiming a file edit", () => {
    render([part("BackgroundShellCreate", { command: "npm run dev" })])
    expect(container.textContent).toContain("npm run dev")
    expect(container.querySelectorAll("button[aria-expanded]")).toHaveLength(1)
    expect(container.textContent).not.toContain("命令调用 1 次")
    expect(container.textContent).not.toContain("文件编辑")
  })

  it("summarizes background commands and file edits without read counts", () => {
    render([
      part("BackgroundShellCreate", { command: "npm run dev" }),
      part("Read", { file_path: "index.html" }, { id: "tool-2", seq: 2, toolUseId: "call-2" }),
      part("Write", { file_path: "style.css" }, { id: "tool-3", seq: 3, toolUseId: "call-3" }),
    ])
    expect(groupLabel()?.textContent).toBe("编辑了文件，运行了命令")
    expect(container.textContent).not.toMatch(/文件编辑|命令调用|工具查看/)
  })

  it("shows a wrapped failed edit's path, original parameters and result separately", () => {
    render([
      part(
        "Edit",
        {
          arguments: {
            file_path: "C:/workspace/index.html",
            old_string: "original",
            new_string: "replacement",
          },
        },
        {
          status: "failed",
          isError: true,
          output: {
            content: [{ type: "text", text: "old_string not found in file." }],
            isError: true,
          },
        }
      ),
    ])
    expect(container.textContent).not.toContain("编辑了 1 个文件")
    const row = click("编辑文件")
    expect(row.getAttribute("aria-expanded")).toBe("true")
    expect(container.textContent).toContain("C:/workspace/index.html")
    expect(container.querySelector('[data-tool-diagnostic][aria-label="失败"]')).not.toBeNull()
    expect(container.textContent).toContain("参数")
    expect(container.textContent).toContain("结果")
    const blocks = [...container.querySelectorAll("pre")].map((element) => element.textContent)
    expect(blocks[0]).toContain('"arguments"')
    expect(blocks[0]).toContain('"old_string": "original"')
    expect(blocks[1]).toContain("old_string not found")
  })

  it("opens a read file at its starting line without loading historical details", () => {
    const onOpenFile = vi.fn()
    const getMessagePart = vi.fn()
    stubToolDetails(getMessagePart)
    render([part("Read", { arguments: { file_path: "C:/workspace/source.ts", offset: 12 } }, {
      output: "HISTORICAL_CONTENT", bodyView: { input: "full", output: "preview" },
    })], false, onOpenFile)
    expect(container.textContent).toContain("已读取")
    expect(container.textContent).not.toContain("HISTORICAL_CONTENT")
    click("source.ts")
    expect(onOpenFile).toHaveBeenCalledWith("C:/workspace/source.ts", 12)
    expect(getMessagePart).not.toHaveBeenCalled()
    expect(container.querySelector('[aria-label="查看读取结果"]')?.getAttribute("aria-expanded")).toBe("false")
  })

  it("opens read history separately and distinguishes it from current file contents", () => {
    const onOpenFile = vi.fn()
    render([part("Read", { file_path: "C:/workspace/source.ts" }, { output: "HISTORICAL_CONTENT" })], false, onOpenFile)
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="查看读取结果"]')!.click())
    expect(container.textContent).toContain("HISTORICAL_CONTENT")
    expect(container.textContent).toContain("当时的读取结果")
    expect(onOpenFile).not.toHaveBeenCalled()
  })

  it("does not mark a failed Read as read in production", () => {
    vi.stubEnv("DEV", false)
    render([part("Read", { file_path: "C:/workspace/missing.ts" }, {
      status: "failed", isError: true, output: "File not found",
    })])
    expect(container.textContent).not.toContain("已读取")
    expect(container.textContent).toContain("读取失败")
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="查看读取结果"]')!.click())
    expect(container.textContent).toContain("File not found")
  })

  it("keeps Read permission feedback visible beside the file link", () => {
    vi.stubEnv("DEV", false)
    render([part("Read", { file_path: "C:/workspace/private.ts" }, {
      status: "pending", metadata: { toolProgress: { phase: "waiting_permission" } },
    })], true)
    expect(container.textContent).toContain("等待你的确认")
    expect(container.textContent).not.toContain("已读取")
  })

  it.each([
    ["C:/workspace/src", { content: [{ type: "text", text: "entry.ts" }], compactSummary: "Read completed: C:/workspace/src; entries=1-1; total=1" }],
    ["shell-output://log-id", "Shell output: log"],
  ])("keeps non-file Read %s expandable", (file_path, output) => {
    const onOpenFile = vi.fn()
    render([part("Read", { file_path }, { output })], false, onOpenFile)
    click("读取文件")
    expect(onOpenFile).not.toHaveBeenCalled()
    expect(container.querySelector("pre")).not.toBeNull()
  })

  it("renders every text block and keeps mixed content and raw result accessible", () => {
    const output = { content: [
      { type: "text", text: "first\nline" },
      { type: "image", source: { type: "file", path: "result.png", mediaType: "image/png" } },
      { type: "text", text: "second block" },
    ], executionState: "completed" }
    render([part("Grep", { pattern: "needle" }, { output })])
    click("搜索文件内容")
    const blocks = [...container.querySelectorAll("[data-tool-output]")].map(element => element.textContent)
    expect(blocks).toEqual(["first\nline", expect.stringContaining("result.png"), "second block"])
    expect(container.querySelector("details")?.textContent).toContain("executionState")
  })

  it("shows Shell commands above plain-text output in its own scroll area", () => {
    render([
      part(
        "Shell",
        { arguments: { command: "Get-ChildItem -Force" } },
        {
          output: {
            content: [{ type: "text", text: "files listed" }],
            isError: false,
          },
        }
      ),
    ])
    click("运行命令")
    const command = [...container.querySelectorAll("[data-shell-command]")][0]
    const output = container.querySelector<HTMLElement>("[data-shell-output]")
    expect(command).toBeDefined()
    expect(output).not.toBeNull()
    expect(command?.textContent).toContain("Get-ChildItem -Force")
    expect(output?.textContent).toBe("files listed")
    expect(
      Boolean(command!.compareDocumentPosition(output!) & Node.DOCUMENT_POSITION_FOLLOWING)
    ).toBe(true)
    expect(output!.className).toContain("overflow-auto")
    expect(container.textContent).not.toContain('"content"')
    expect(container.textContent).not.toContain("参数")
    expect(container.textContent).not.toContain("结果")
  })

  it.each([
    ["completed", 0, "命令已退出 · 退出码 0"],
    ["failed", 7, "命令失败 · 退出码 7"],
    ["timed_out", 1, undefined],
    ["interrupted", 1, undefined],
    ["completed", null, undefined],
  ])("uses Shell result metadata for %s with exit code %s", (status, exitCode, label) => {
    render([
      part("Shell", { command: "check" }, {
        status: "running",
      }),
      part("Shell", {}, {
        id: "result-1",
        seq: 2,
        type: "tool_result",
        isError: status !== "completed",
        metadata: { status, exitCode },
        output: "FAIL: original diagnostic",
      }),
    ])
    click("运行命令")
    expect(container.querySelector("[data-shell-output]")?.textContent).toBe("FAIL: original diagnostic")
    if (label) expect(container.textContent).toContain(label)
    else expect(container.textContent).not.toContain("退出码")
  })

  it("shows the completed-file summary when a legacy edit's result has arrived", () => {
    render([
      part(
        "Edit",
        { arguments: { file_path: "index.html", old_string: "old", new_string: "new" } },
        { status: "running" }
      ),
      part(
        "Edit",
        {},
        {
          id: "result-1",
          seq: 2,
          type: "tool_result",
          output: "Successfully edited index.html",
          isError: false,
        }
      ),
    ])
    expect(container.textContent).toContain("已编辑 1 个文件")
    expect(container.textContent).toContain("index.html")
  })

  it("distinguishes invalid JSON from a legitimate empty input", () => {
    render([
      part(
        "Shell",
        {},
        {
          status: "failed",
          isError: true,
          metadata: { toolInputError: { reason: "invalid_json", argumentLength: 12 } },
          output: "Tool input parsing failed",
        }
      ),
    ])
    click("运行命令")
    expect(container.textContent).toContain("参数解析失败")
    expect(container.textContent).not.toContain("无参数")
  })

  it("does not keep a completed legacy result shimmering or claim a failed command ran successfully", () => {
    render([
      part("Shell", { command: "exit 1" }, { status: "running" }),
      part(
        "Shell",
        {},
        { id: "result-1", seq: 2, type: "tool_result", isError: true, output: "exit code 1" }
      ),
    ])
    click("运行命令")
    expect(container.querySelector('[data-tool-diagnostic][aria-label="失败"]')).not.toBeNull()
    expect(container.querySelector(".shimmer")).toBeNull()
    expect(container.textContent).toContain("exit code 1")
    expect(container.querySelector("[data-shell-command]")?.textContent).toBe("exit 1")
  })
})


it("keeps expanded tool details across virtual row unmounts without executing the tool", () => {
  const call = part("Bash", { command: "pnpm test" }, { output: "a long saved tool result" })
  function show(visible: boolean) {
    act(() =>
      root.render(
        <ConversationScrollerProvider>
          <TooltipProvider>
            {visible ? (
              <AssistantMessage
                parts={[call]}
                streaming={false}
                onOpenFile={vi.fn()}
                canOpenReview={false}
                onOpenReview={vi.fn()}
                onOpenTerminal={vi.fn()}
              />
            ) : null}
          </TooltipProvider>
        </ConversationScrollerProvider>
      )
    )
  }
  show(true)
  expect(container.textContent).not.toContain("a long saved tool result")
  click("运行命令")
  expect(container.textContent).toContain("a long saved tool result")
  show(false)
  show(true)
  expect(container.textContent).toContain("a long saved tool result")
  click("运行命令")
  show(false)
  show(true)
  expect(container.textContent).not.toContain("a long saved tool result")
})
