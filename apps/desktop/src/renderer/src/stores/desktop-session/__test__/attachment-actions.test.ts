import { VykorApiError } from "@rzx/client"
import { businessDataFixture } from "@renderer/lib/__test__/business-data-fixture"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetDesktopSessionStore } from "../store-test-fixtures"
import { useDesktopSessionStore } from "../store"
import { attachmentConnectionFixture } from "./attachment-connection-fixture"

describe("desktop attachment actions", () => {
  beforeEach(() => {
    resetDesktopSessionStore()
    attachmentConnectionFixture()
    useDesktopSessionStore.setState({ attachmentSupport: {
      daemonSupported: true, interactionEnabled: true, uploadModes: ["single"], limits: null,
    } })
  })
  afterEach(() => vi.restoreAllMocks())

  it("checks the document limit before uploading and keeps server rejections distinct from connection loss", async () => {
    const { uploadDraft, draftStatus } = attachmentConnectionFixture()
    const scope = "session:a"
    const state = useDesktopSessionStore.getState
    await state().addDroppedAttachments(scope, [{ name: "scan.PDF", size: 64 * 1024 * 1024 + 1 } as File])
    expect(uploadDraft).not.toHaveBeenCalled()
    expect(state().composerDraftsByScope[scope]?.attachmentPreparation?.error).toContain("64 MB")
    uploadDraft.mockRejectedValueOnce(new VykorApiError("attachment_document_invalid: invalid", 400, {}))
    await state().addDroppedAttachments(scope, [new File(["invalid"], "report.docx")])
    expect(draftStatus).not.toHaveBeenCalled()
    expect(state().composerDraftsByScope[scope]?.attachments[0]).toMatchObject({
      status: "failed", error: { code: "attachment_document_invalid", retryable: false },
    })
  })
  it("adds numbered image feedback to its captured composer without losing references or sending", async () => {
    const scope = "session:a"
    const reference = {
      type: "mention" as const,
      displayName: "screen.tsx",
      name: "screen.tsx",
      path: "screen.tsx",
    }
    useDesktopSessionStore.setState({
      activeSessionId: "b",
      composerDraftsByScope: {
        [scope]: {
          document: { version: 1, items: [reference, { type: "text", text: "已有意见" }] },
          attachments: [],
        },
      },
    })
    vi.stubGlobal("window", {
      desktop: { businessData: businessDataFixture, attachments: { uploadClipboardImage: vi.fn(async () => {}) } },
    })
    await useDesktopSessionStore.getState().addImageFeedback(scope, {
      original: {
        bytes: new Uint8Array([1]).buffer,
        mediaType: "image/png",
        displayName: "screen.png",
      },
      marked: {
        bytes: new Uint8Array([2]).buffer,
        mediaType: "image/png",
        displayName: "screen-批注.png",
      },
      text: "1. 增加间距",
    })
    const state = useDesktopSessionStore.getState()
    expect(state.composerDraftsByScope[scope]!.document.items[0]).toEqual(reference)
    expect(state.composerDraftsByScope[scope]!.document.items[1]).toEqual({
      type: "text",
      text: "已有意见\n\n1. 增加间距",
    })
    expect(state.composerDraftsByScope[scope]!.attachments.map((a) => a.displayName)).toEqual([
      "screen.png",
      "screen-批注.png",
    ])
    expect(state.composerDraftsByScope["session:b"]).toBeUndefined()
  })

  it("does not change a draft when image feedback attachments are disabled", async () => {
    useDesktopSessionStore.setState({
      attachmentSupport: {
        ...useDesktopSessionStore.getState().attachmentSupport!,
        interactionEnabled: false,
      },
    })
    await expect(
      useDesktopSessionStore.getState().addImageFeedback("session:a", {
        original: { bytes: new ArrayBuffer(1), mediaType: "image/png", displayName: "a.png" },
        marked: { bytes: new ArrayBuffer(1), mediaType: "image/png", displayName: "b.png" },
        text: "意见",
      })
    ).rejects.toThrow()
    expect(useDesktopSessionStore.getState().composerDraftsByScope).toEqual({})
  })

  it("keeps every attachment entry point disabled when the production capability gate is off", async () => {
    const pickFiles = vi.fn()
    const pickImages = vi.fn()
    const stageDroppedFiles = vi.fn()
    const uploadClipboardImage = vi.fn()
    vi.stubGlobal("window", {
      desktop: { businessData: businessDataFixture,
        attachments: { pickFiles, pickImages, stageDroppedFiles, uploadClipboardImage },
      },
    })
    useDesktopSessionStore.setState({
      attachmentSupport: {
        daemonSupported: true,
        interactionEnabled: false,
        uploadModes: ["single"],
        limits: null,
      },
    })

    await useDesktopSessionStore.getState().pickAttachmentFiles("session:a")
    await useDesktopSessionStore.getState().pickAttachmentImages("session:a")
    await useDesktopSessionStore.getState().addDroppedAttachments("session:a", [{} as File])
    await useDesktopSessionStore.getState().addClipboardAttachment("session:a", {
      bytes: Uint8Array.of(1).buffer,
      displayName: "clipboard.png",
      mediaType: "image/png",
    })

    expect(pickFiles).not.toHaveBeenCalled()
    expect(pickImages).not.toHaveBeenCalled()
    expect(stageDroppedFiles).not.toHaveBeenCalled()
    expect(uploadClipboardImage).not.toHaveBeenCalled()
    expect(useDesktopSessionStore.getState().composerDraftsByScope["session:a"]).toBeUndefined()
  })

  it("treats a missing attachment capability from an older bootstrap as disabled", async () => {
    const pickFiles = vi.fn()
    vi.stubGlobal("window", {
      desktop: { businessData: businessDataFixture, attachments: { pickFiles } },
    })
    useDesktopSessionStore.setState({ attachmentSupport: undefined as never })

    await expect(
      useDesktopSessionStore.getState().pickAttachmentFiles("session:a")
    ).resolves.toBeUndefined()
    expect(pickFiles).not.toHaveBeenCalled()
  })

})
