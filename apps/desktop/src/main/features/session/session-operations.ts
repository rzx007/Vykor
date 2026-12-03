import type { AdmitClientPromptInput, VykorClient } from "@rzx/client"
import { INTERACTIVE_UI_REPLY_FORMAT } from "@vykor/protocol"

import type {
  InterruptDesktopSessionInput,
  SendDesktopPromptInput,
} from "@shared/session-types"
import {
  execGit,
  listLocalBranches,
} from "./project-operations-support"
import {
  hasPromptItems,
  normalizePromptAttachments,
  requirePromptItems,
  requireString,
  resolveRequiredPath,
} from "./session-operation-input"
type SessionsClient = Pick<VykorClient, "sessions">

export { requireString } from "./session-operation-input"

export class SessionOperations {
  async readLocalProjectDirectory(inputPath: string) {
    const path = resolveRequiredPath(inputPath)
    try {
      const branches = await listLocalBranches(path)
      const branch = await execGit(path, ["symbolic-ref", "--quiet", "--short", "HEAD"]).then(
        ({ stdout }) => stdout.trim() || null,
        () => null
      )
      return { path, git: true, branch, branches }
    } catch {
      return { path, git: false, branch: null, branches: [] }
    }
  }

  async sendPrompt(
    client: { sessions: Pick<VykorClient["sessions"], "admitPrompt"> },
    input: SendDesktopPromptInput
  ): Promise<void> {
    const id = requireString(input.id, "输入 ID")
    const sessionId = requireString(input.sessionId, "会话 ID")
    if (input.delivery !== undefined && input.delivery !== "queue" && input.delivery !== "steer")
      throw new Error("消息发送方式无效。")
    if (input.delivery === "steer") requireString(input.expectedActiveRunId, "当前 Run ID")
    else if (input.expectedActiveRunId !== undefined) throw new Error("排队消息无需指定当前 Run。")
    const items = requirePromptItems(input.items)
    const attachments = normalizePromptAttachments(input.attachments, true)
    if (!hasPromptItems(items) && attachments.length === 0) {
      throw new Error("消息内容和附件不能同时为空。")
    }
    const request: AdmitClientPromptInput = {
      id,
      items,
      attachments,
      delivery: input.delivery ?? "queue",
      ...(input.expectedActiveRunId === undefined
        ? {}
        : { expectedActiveRunId: input.expectedActiveRunId }),
      metadata: {
        ...(input.delivery !== "steer" && input.interactiveUiEnabled === true
          ? { replyPresentation: INTERACTIVE_UI_REPLY_FORMAT }
          : {}),
        origin: {
          client: "desktop",
          component: "composer",
          action: "append_prompt",
        },
      },
    }
    await client.sessions.admitPrompt(sessionId, request)
  }

  async interruptSession(
    client: SessionsClient,
    input: InterruptDesktopSessionInput
  ): Promise<void> {
    const sessionId = requireString(input.sessionId, "会话 ID")
    const expectedRunId =
      input.expectedRunId === undefined
        ? undefined
        : requireString(input.expectedRunId, "预期运行 ID")
    await client.sessions.interrupt(sessionId, {
      ...(expectedRunId ? { expectedRunId } : {}),
    })
  }
}
