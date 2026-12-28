import type { ServerCapabilities } from "@rzx/client"
import { describe, expect, it } from "vitest"

import {
  disabledDesktopAttachmentSupport,
  normalizeDesktopAttachmentSupport,
  resolveDesktopAttachmentSupport,
  resolveDesktopAttachmentCompatibility,
  areDesktopAttachmentsSendable,
} from "./attachment-types"

const attachmentLimits = {
  maxFilesPerPrompt: 20,
  maxBytesPerFile: 100 * 1024 * 1024,
  maxBytesPerPrompt: 250 * 1024 * 1024,
  maxSessionReferencedBytes: 2 * 1024 * 1024 * 1024,
  resumableThresholdBytes: 25 * 1024 * 1024,
  uploadSessionTtlMs: 24 * 60 * 60 * 1_000,
  stagingTtlMs: 24 * 60 * 60 * 1_000,
}

const attachmentCapabilities: ServerCapabilities = {
  serverVersion: "0.1.0",
  protocol: { version: 2 },
  features: { attachments: 1, ordinarySessionPrompt: 3 },
  attachments: {
    uploadModes: ["single"],
    limits: attachmentLimits,
  },
}

describe("resolveDesktopAttachmentSupport", () => {
  it("normalizes an older bootstrap without attachment capability to disabled", () => {
    expect(normalizeDesktopAttachmentSupport(undefined)).toBe(disabledDesktopAttachmentSupport)
  })

  it("enables the daemon attachment contract in development", () => {
    expect(
      resolveDesktopAttachmentSupport(attachmentCapabilities, {
        isPackaged: false,
        forceDisable: false,
      })
    ).toEqual({
      daemonSupported: true,
      interactionEnabled: true,
      uploadModes: ["single"],
      limits: attachmentLimits,
    })
  })

  it("keeps an old daemon on the text-only path", () => {
    expect(
      resolveDesktopAttachmentSupport(
        {
          serverVersion: "0.1.0",
          protocol: { version: 2 },
          features: {},
        },
        { isPackaged: false, forceDisable: false }
      )
    ).toEqual({
      daemonSupported: false,
      interactionEnabled: false,
      uploadModes: [],
      limits: null,
    })
  })

  it.each([undefined, 1, 2])("keeps uploads disabled without draft reconciliation (ordinarySessionPrompt=%s)", feature => {
    const capabilities = { ...attachmentCapabilities, features: { attachments: 1,
      ...(feature === undefined ? {} : { ordinarySessionPrompt: feature }) } }
    const support = resolveDesktopAttachmentSupport(capabilities, { isPackaged: true, forceDisable: false })
    expect(support.interactionEnabled).toBe(false)
    expect(support.daemonSupported).toBe(true)
    expect(support.limits).toEqual(attachmentLimits)
  })

  it("enables packaged attachments by default and allows an explicit kill switch", () => {
    expect(
      resolveDesktopAttachmentSupport(attachmentCapabilities, {
        isPackaged: true,
        forceDisable: false,
      }).interactionEnabled
    ).toBe(true)

    expect(
      resolveDesktopAttachmentSupport(attachmentCapabilities, {
        isPackaged: true,
        forceDisable: true,
      }).interactionEnabled
    ).toBe(false)
  })
})

describe("desktop attachment compatibility", () => {
  it.each([
    ["notes.txt", "text/plain"],
    ["README.md", "application/octet-stream"],
    ["index.ts", "application/octet-stream"],
    ["payload.json", "application/json"],
    ["photo.png", "image/png"],
    ["report.PDF", "application/pdf"],
    ["proposal.docx", "application/zip"],
    ["table.xlsx", "application/octet-stream"],
    ["slides.pptx", "application/zip"],
    ["source.zip", "application/zip"],
    ["SOURCE.ZIP", "application/octet-stream"],
  ])("allows %s", (displayName, mediaType) => {
    expect(resolveDesktopAttachmentCompatibility({
      displayName,
      declaredMediaType: mediaType,
      mediaType,
    })).toEqual({ supported: true })
  })

  it.each([
    ["report.pdf", "application/octet-stream", "暂不支持此文档格式（支持 PDF、DOCX、XLSX、PPTX）"],
    ["source.7z", "application/x-7z-compressed", "暂不支持压缩包"],
    ["program.exe", "application/octet-stream", "暂不支持这种二进制文件"],
  ])("blocks %s", (displayName, mediaType, reason) => {
    expect(resolveDesktopAttachmentCompatibility({
      displayName,
      declaredMediaType: mediaType,
      mediaType,
    })).toEqual({ supported: false, reason })
  })

  it("requires every draft to be ready and supported before sending", () => {
    expect(areDesktopAttachmentsSendable([{
      draftId: "d", taskId: "t", displayName: "report.doc",
      declaredMediaType: "application/pdf", mediaType: "application/pdf",
      sizeBytes: 4, status: "ready", bytesUploaded: 4, progress: 1, assetId: "a",
    }])).toBe(false)
  })
})
