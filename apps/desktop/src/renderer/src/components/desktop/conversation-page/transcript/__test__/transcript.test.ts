import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import type { DesktopSessionMessage, DesktopSessionPart } from "@shared/session-types"
import { MessageBlock } from "../../message/blocks/message-block"
import { renderUserItems } from "../../message/blocks/user-display-items"
import { visibleTranscriptParts } from "../transcript-visibility"
import { ConversationTranscript } from "../transcript"
import { MessageScroller, MessageScrollerProvider } from "@renderer/components/ui/message-scroller"

describe("conversation running activity", () => {
  it.each([false, true])("shows only one running indicator after supplemental input (reply started=%s)", replyStarted => {
    const messages = [
      { id: "u1", role: "user", inputId: "i1", runId: "r" },
      { id: "a1", role: "assistant", inputId: "i1", runId: "r" },
      { id: "u2", role: "user", inputId: "i2", runId: "r" },
      { id: "a2", role: "assistant", inputId: "i2", runId: "r" },
    ].filter(message => replyStarted || message.id !== "a2")
      .map((message, index) => ({ ...message, sessionId: "s", seq: index + 1, metadata: {}, createdAt: index + 1, updatedAt: index + 1 })) as DesktopSessionMessage[]
    const parts = messages.map((message, index) => ({ id: `p${index}`, sessionId: "s", messageId: message.id,
      seq: index + 1, type: "text", status: "completed", text: message.id, metadata: {}, createdAt: 1, updatedAt: 1 })) as DesktopSessionPart[]
    const html = renderToStaticMarkup(createElement(ConversationTranscript, {
      messages, parts, runs: [{ id: "r", sessionId: "s", inputId: "i1", status: "running", metadata: {}, startedAt: 1, createdAt: 1, updatedAt: 1 }],
      running: true, canEditLastUserMessage: false, canOpenReview: false,
      onEditLastUserMessage: () => {}, onCopyAssistantMessage: () => {}, onOpenFile: () => {}, onOpenReview: () => {}, onOpenTerminal: () => {},
    }))
    expect(html).toContain("a1")
    if (replyStarted) expect(html).toContain("a2")
    expect(html.match(/data-task-duration/g)).toHaveLength(1)
    expect(html.indexOf("data-task-duration")).toBeGreaterThan(html.indexOf(replyStarted ? ">a2<" : ">a1<"))
    expect(html).not.toContain("用时")
  })
  it("shows a localized preparation row without jargon or duplicated character counts before a real call exists", () => {
    const messages: DesktopSessionMessage[] = []
    const parts: DesktopSessionPart[] = []
    const html = renderToStaticMarkup(
      createElement(
        MessageScrollerProvider,
        null,
        createElement(
          MessageScroller,
          null,
          createElement(ConversationTranscript, {
            messages,
            parts,
            runs: [
              {
                id: "r",
                sessionId: "s",
                inputId: "input",
                status: "running",
                metadata: {
                  toolGeneration: [
                    {
                      generationId: "g",
                      attempt: 1,
                      toolKey: "0",
                      toolUseId: "call",
                      toolName: "Write",
                      receivedChars: 8192,
                    },
                  ],
                },
                createdAt: 1,
                updatedAt: 1,
              },
            ],
            running: true,
            canEditLastUserMessage: false,
            canOpenReview: false,
            onEditLastUserMessage: () => undefined,
            onCopyAssistantMessage: () => undefined,
            onOpenFile: () => undefined,
            onOpenReview: () => undefined,
            onOpenTerminal: () => undefined,
          })
        )
      )
    )
    expect(html).not.toContain("aria-expanded=")
    expect(html).toContain('role="img" aria-label="正在生成文件内容，尚未开始执行"')
    expect(html).toContain("写入文件")
    expect(html).not.toContain("准备中")
    expect(html).toContain("正在处理")
    expect(html).not.toMatch(/Write|生成参数|已接收|8,192|字符/)
    expect(html).not.toContain("文件编辑 1 次")
    expect(html).not.toContain("已编辑")
    expect(messages).toEqual([])
    expect(parts).toEqual([])
  })

  it("keeps an understandable running status for legacy progress without a tool name", () => {
    const html = renderToStaticMarkup(
      createElement(
        MessageScrollerProvider,
        null,
        createElement(
          MessageScroller,
          null,
          createElement(ConversationTranscript, {
            messages: [],
            parts: [],
            runs: [
              {
                id: "r",
                sessionId: "s",
                status: "running",
                metadata: { toolGeneration: [{ receivedChars: 8192 }] },
                createdAt: 1,
                updatedAt: 1,
              },
            ],
            running: true,
            canEditLastUserMessage: false,
            canOpenReview: false,
            onEditLastUserMessage: () => undefined,
            onCopyAssistantMessage: () => undefined,
            onOpenFile: () => undefined,
            onOpenReview: () => undefined,
            onOpenTerminal: () => undefined,
          })
        )
      )
    )
    expect(html).toContain("正在处理")
    expect(html).not.toMatch(/参数|8,192|字符/)
    expect(html).not.toContain("等待模型响应")
  })
})

describe("visibleTranscriptParts", () => {
  it("renders a model switch presentation message as an accessible divider", () => {
    const html = renderToStaticMarkup(
      createElement(MessageBlock, {
        message: {
          id: "model-switch",
          sessionId: "session-1",
          seq: 1,
          role: "system",
          metadata: {
            presentation: {
              kind: "model_switch",
              fromModel: "GLM-5.3",
              toModel: "GLM-5.3-Flash",
            },
          },
          createdAt: 1,
          updatedAt: 1,
        },
        parts: [],
        streaming: false,
        onOpenFile: () => undefined,
        canOpenReview: false,
        onOpenReview: () => undefined,
        onOpenTerminal: () => undefined,
      })
    )

    expect(html).toContain('role="separator"')
    expect(html).toContain("模型已切换")
    expect(html).toContain("GLM-5.3")
    expect(html).toContain("GLM-5.3-Flash")
    expect(html).toContain('aria-label="模型已切换 GLM-5.3 到 GLM-5.3-Flash"')
  })

  it("keeps ordinary system messages in their existing text presentation", () => {
    const html = renderToStaticMarkup(
      createElement(MessageBlock, {
        message: {
          id: "ordinary-system",
          sessionId: "session-1",
          seq: 1,
          role: "system",
          metadata: {},
          createdAt: 1,
          updatedAt: 1,
        },
        parts: [
          {
            id: "ordinary-system-part",
            sessionId: "session-1",
            messageId: "ordinary-system",
            seq: 1,
            type: "text",
            status: "completed",
            text: "普通系统提示",
            metadata: {},
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        streaming: false,
        onOpenFile: () => undefined,
        canOpenReview: false,
        onOpenReview: () => undefined,
        onOpenTerminal: () => undefined,
      })
    )

    expect(html).toContain("普通系统提示")
    expect(html).not.toContain('role="separator"')
  })

  it("renders structured user items inline in their original order without exposing paths", () => {
    const message: DesktopSessionMessage = {
      id: "message-skill",
      sessionId: "session-1",
      seq: 1,
      role: "user",
      inputId: "input-skill",
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    }
    const html = renderToStaticMarkup(
      createElement(MessageBlock, {
        message,
        parts: [
          {
            id: "text-skill",
            sessionId: "session-1",
            messageId: "message-skill",
            seq: 0,
            type: "text",
            status: "completed",
            text: "使用 $archify 画一下系统架构",
            metadata: {
              items: [
                { type: "text", text: "使用 " },
                {
                  type: "skill",
                  name: "archify",
                  displayName: "Archify",
                  path: "D:/skills/archify/SKILL.md",
                  source: "project",
                },
                { type: "text", text: " 画一下系统架构" },
                {
                  type: "skill",
                  name: "writing-plans",
                  displayName: "Writing Plans",
                  path: "D:/skills/writing-plans/SKILL.md",
                  source: "user",
                },
              ],
            },
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        streaming: false,
        onOpenFile: () => undefined,
        canOpenReview: false,
        onOpenReview: () => undefined,
        onOpenTerminal: () => undefined,
      })
    )

    expect(html).not.toContain('aria-label="使用的技能"')
    expect(html).toContain("Archify")
    expect(html).toContain("Writing Plans")
    expect(html).toContain("画一下系统架构")
    expect(html).not.toContain("SKILL.md")
    expect(html.indexOf("使用 ")).toBeLessThan(html.indexOf("Archify"))
    expect(html.indexOf("Archify")).toBeLessThan(html.indexOf("画一下系统架构"))
    expect(html.indexOf("画一下系统架构")).toBeLessThan(html.indexOf("Writing Plans"))
    expect(html).toContain("align-middle")
  })

  it("keeps a collapsed long user message visually unified across its fade and action row", () => {
    const html = renderToStaticMarkup(
      createElement(MessageBlock, {
        message: {
          id: "long-user-message",
          sessionId: "session-1",
          seq: 1,
          role: "user",
          metadata: {},
          createdAt: 1,
          updatedAt: 1,
        },
        parts: [
          {
            id: "long-user-message-text",
            sessionId: "session-1",
            messageId: "long-user-message",
            seq: 1,
            type: "text",
            status: "completed",
            text: "长提问内容 ".repeat(200),
            metadata: {},
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        streaming: false,
        onOpenFile: () => undefined,
        canOpenReview: false,
        onOpenReview: () => undefined,
        onOpenTerminal: () => undefined,
      })
    )

    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain("bg-user-message-bubble")
    expect(html).toContain("to-user-message-bubble")
    expect(html).toContain("bg-user-message-bubble/55")
    expect(html).not.toContain("bg-input/60")
    expect(html).not.toContain("gap-1 border-t border-border/40")
  })

  it("keeps ordered text and skill display items for transcript rendering", () => {
    expect(
      renderUserItems([
        { type: "text", text: "使用 " },
        { type: "skill", name: "a", path: "/a/SKILL.md", displayName: "Skill A" },
        { type: "text", text: " 然后 " },
        { type: "skill", name: "b", path: "/b/SKILL.md", displayName: "Skill B" },
      ])
    ).toEqual([
      { kind: "text", text: "使用 " },
      { kind: "skill", name: "a", displayName: "Skill A" },
      { kind: "text", text: " 然后 " },
      { kind: "skill", name: "b", displayName: "Skill B" },
    ])
  })

  it("keeps a Chinese skill name as a rich transcript item", () => {
    expect(
      renderUserItems([
        {
          type: "skill",
          name: "会议纪要汇总工作流",
          path: "D:/skills/meeting-summary/SKILL.md",
          displayName: "会议纪要汇总工作流",
        },
        { type: "text", text: " 这是什么技能" },
      ])
    ).toEqual([
      {
        kind: "skill",
        name: "会议纪要汇总工作流",
        displayName: "会议纪要汇总工作流",
      },
      { kind: "text", text: " 这是什么技能" },
    ])
  })

  it("renders a skill-only structured message without a capsule", () => {
    const html = renderToStaticMarkup(
      createElement(MessageBlock, {
        message: {
          id: "skill-only",
          sessionId: "session-1",
          seq: 1,
          role: "user",
          metadata: {},
          createdAt: 1,
          updatedAt: 1,
        },
        parts: [
          {
            id: "skill-only-text",
            sessionId: "session-1",
            messageId: "skill-only",
            seq: 0,
            type: "text",
            status: "completed",
            text: "",
            metadata: {
              items: [
                {
                  type: "skill",
                  name: "archify",
                  displayName: "Archify",
                  path: "D:/skills/archify/SKILL.md",
                },
              ],
            },
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        streaming: false,
        onOpenFile: () => undefined,
        canOpenReview: false,
        onOpenReview: () => undefined,
        onOpenTerminal: () => undefined,
      })
    )

    expect(html).toContain("Archify")
    expect(html).not.toContain('aria-label="使用的技能"')
    expect(html).not.toContain("SKILL.md")
  })

  it("removes reasoning from a read-only child replay without hiding other activity", () => {
    const parts = [
      part("reasoning", "private reasoning"),
      part("text", "visible answer"),
      part("tool", undefined, "read_file"),
      part("tool_result", "visible result"),
      part("error", "visible failure"),
    ]

    const visible = visibleTranscriptParts(parts, false)

    expect(visible.map((item) => item.type)).toEqual(["text", "tool", "tool_result", "error"])
    expect(visible.some((item) => item.text === "private reasoning")).toBe(false)
  })

  it("keeps reasoning in the normal conversation transcript", () => {
    const parts = [part("reasoning", "normal reasoning")]

    expect(visibleTranscriptParts(parts, true)).toBe(parts)
  })

  it("renders attachments above user text and hides internal transformation parts", () => {
    const message: DesktopSessionMessage = {
      id: "message-1",
      sessionId: "session-1",
      seq: 1,
      role: "user",
      inputId: "input-1",
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    }
    const html = renderToStaticMarkup(
      createElement(MessageBlock, {
        message,
        parts: [
          {
            id: "text-1",
            sessionId: "session-1",
            messageId: "message-1",
            seq: 0,
            type: "text",
            status: "completed",
            text: "解析一下",
            metadata: {},
            createdAt: 1,
            updatedAt: 1,
          },
          {
            id: "attachment-1",
            sessionId: "session-1",
            messageId: "message-1",
            seq: 1,
            type: "attachment",
            status: "completed",
            assetId: "asset-1",
            intent: "auto",
            displayName: "evidence.pdf",
            mediaType: "application/pdf",
            sizeBytes: 10,
            metadata: {},
            createdAt: 1,
            updatedAt: 1,
          },
          {
            id: "transformation-1",
            sessionId: "session-1",
            messageId: "message-1",
            seq: 2,
            type: "transformation",
            status: "completed",
            assetId: "asset-1",
            kind: "direct",
            metadata: {},
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        streaming: false,
        userActions: { canEdit: true, onEdit: () => undefined },
        onOpenFile: () => undefined,
        canOpenReview: false,
        onOpenReview: () => undefined,
        onOpenTerminal: () => undefined,
      })
    )

    expect(html).toContain("evidence.pdf")
    expect(html.indexOf("evidence.pdf")).toBeLessThan(html.indexOf("解析一下"))
    expect(html).not.toContain("附件已处理")
    expect(html).not.toContain("已作为原生图片输入")
    expect(html).toContain('aria-label="重新编辑"')
    expect(html).not.toContain("已发送消息")
  })

  it("renders generated image attachments inside assistant messages", () => {
    const message: DesktopSessionMessage = {
      id: "assistant-message",
      sessionId: "session-1",
      seq: 2,
      role: "assistant",
      runId: "run-1",
      metadata: {},
      createdAt: 2,
      updatedAt: 2,
    }
    const html = renderToStaticMarkup(
      createElement(MessageBlock, {
        message,
        parts: [
          {
            id: "image-1",
            sessionId: "session-1",
            messageId: "assistant-message",
            seq: 0,
            type: "tool",
            status: "completed",
            toolUseId: "image-1",
            toolName: "ImageGeneration",
            input: { prompt: "draw", ratio: "1:1" },
            metadata: { hostImageGeneration: true },
            createdAt: 2,
            updatedAt: 2,
          },
          {
            id: "generated-attachment:image-1:0",
            sessionId: "session-1",
            messageId: "assistant-message",
            seq: 1,
            type: "attachment",
            status: "completed",
            assetId: "att-generated",
            intent: "tool_resource",
            displayName: "generated-image-1.png",
            mediaType: "image/png",
            sizeBytes: 128,
            metadata: { source: "image_generation", toolUseId: "image-1", hostImageGeneration: true },
            createdAt: 2,
            updatedAt: 2,
          },
        ],
        streaming: false,
        onOpenFile: () => undefined,
        canOpenReview: false,
        onOpenReview: () => undefined,
        onOpenTerminal: () => undefined,
      })
    )

    expect(html).toContain('aria-label="生成的附件"')
    expect(html).toContain("data-generated-image-gallery")
    expect(html).toContain("generated-image-1.png")
    expect(html).toContain("正在读取图片")
  })

  it("renders committed native and legacy images beside the system compaction divider", () => {
    const message: DesktopSessionMessage = {
      id: "compaction", sessionId: "session-1", seq: 3, role: "system",
      metadata: { presentation: { kind: "context_compaction", phase: "completed" } },
      createdAt: 3, updatedAt: 3,
    }
    const base = { sessionId: message.sessionId, messageId: message.id, createdAt: 3, updatedAt: 3 }
    const html = renderToStaticMarkup(createElement(MessageBlock, {
      message, streaming: false, canOpenReview: false,
      onOpenFile: () => undefined, onOpenReview: () => undefined, onOpenTerminal: () => undefined,
      parts: [
        { ...base, id: "native", type: "text", status: "completed", seq: 1,
          metadata: { generatedImage: true, modelGeneration: { generationId: "generation", attempt: 1, committed: true } },
          mediaType: "image/png", sizeBytes: 69 },
        { ...base, id: "old", type: "attachment", status: "completed", seq: 2,
          metadata: { source: "image_generation", toolUseId: "verified-old-call", hostImageGeneration: true },
          intent: "tool_resource", assetId: "archived-asset", mediaType: "image/png",
          sizeBytes: 123, displayName: "archived.png" },
        { ...base, id: "discarded", type: "text", status: "interrupted", seq: 3,
          metadata: { generatedImage: true } },
      ],
    }))
    expect(html.indexOf("已压缩上下文")).toBeLessThan(html.indexOf("正在读取图片"))
    expect(html.match(/正在读取图片/g)).toHaveLength(2)
    expect(html).toContain("archived.png")
    expect(html).not.toContain("图片生成已取消")
  })

  it("removes internal transformation parts from the visible transcript", () => {
    const transformation = {
      id: "transformation-1",
      sessionId: "session-1",
      messageId: "message-1",
      seq: 1,
      type: "transformation" as const,
      status: "completed" as const,
      assetId: "asset-1",
      kind: "direct" as const,
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    }

    expect(visibleTranscriptParts([transformation], true)).toEqual([])
    expect(visibleTranscriptParts([transformation], false)).toEqual([])
  })
})

function part(
  type: "text" | "reasoning" | "tool" | "tool_result" | "error" | "log",
  text?: string,
  toolName?: string
): DesktopSessionPart {
  return {
    id: `${type}-part`,
    sessionId: "child-session",
    messageId: "message",
    seq: 1,
    type,
    status: "completed",
    ...(text ? { text } : {}),
    ...(toolName ? { toolName } : {}),
    metadata: {},
    createdAt: 1,
    updatedAt: 1,
  }
}
