import type { OrdinaryPromptReceipt } from "@rzx/client"
import type { SidebarConnection } from "./sidebar-query"
import type { PendingPromptSubmission } from "./types"

export function ordinaryPromptInput(pending: PendingPromptSubmission) {
  if (!pending.libraryID) throw new Error("发送记录缺少原会话库身份。")
  return {
    libraryID: pending.libraryID, sessionID: pending.sessionId, inputID: pending.id,
    items: pending.browserAnnotationContext
      ? [...pending.items, { type: "text" as const, text: pending.browserAnnotationContext }] : pending.items,
    delivery: pending.delivery, expectedActiveRunId: pending.expectedActiveRunId,
    interactiveUiEnabled: pending.interactiveUiEnabled,
    ...(pending.pluginAppContextIds?.length ? { appContextIDs: pending.pluginAppContextIds } : {}),
    ...(pending.attachments.length ? {
      attachments: pending.attachments.map(({ assetId, intent, displayName }) => ({ assetId, intent, displayName })),
      attachmentDraftIDs: pending.draftAttachmentIds,
    } : {}),
  }
}

export async function submitOrdinaryPrompt(
  connection: Pick<SidebarConnection, "prompt" | "reconcilePrompt" | "writeAccess">,
  pending: PendingPromptSubmission,
  options: { retry: boolean; save(): boolean | Promise<boolean>; assertCurrent?(): void; prepareAppContexts?(): Promise<string>; signal?: AbortSignal }
): Promise<OrdinaryPromptReceipt> {
  const input = ordinaryPromptInput(pending)
  const request = { signal: options.signal }
  if (pending.clientID) {
    const access = await connection.writeAccess(request)
    if (access.clientID !== pending.clientID || access.libraryID !== pending.libraryID)
      throw new Error("原临时聊天的客户端身份已变化，原输入已保留，不会自动重放。")
  }
  if (options.retry) {
    try {
      const result = await connection.reconcilePrompt(input, request)
      if (result.status === "admitted") return result
      if (result.status !== "not_admitted") throw new Error("daemon 尚无足够记录。")
    } catch (error) {
      throw new Error("发送结果仍待核对，请连接原会话库后重试。", { cause: error })
    }
  }
  if (!await options.save()) throw new Error("无法保存发送记录，本次未提交。")
  options.assertCurrent?.()
  options.signal?.throwIfAborted()
  const access = await connection.writeAccess(request)
  if (access.libraryID !== pending.libraryID || !access.operations.includes("prompt") ||
      !access.operations.includes("prompt.reconcile"))
    throw new Error("当前连接未开放普通会话发送，原发送记录已保留。")
  let appContextCaptureID: string | undefined
  if (input.appContextIDs?.length) {
    if (!options.prepareAppContexts) throw new Error("插件上下文的宿主授权已失效，原草稿已保留。")
    appContextCaptureID = await options.prepareAppContexts()
    options.signal?.throwIfAborted()
  }
  options.assertCurrent?.()
  try {
    return await connection.prompt({ ...input, ...(appContextCaptureID ? { appContextCaptureID } : {}) }, request)
  } catch (error) {
    throw new Error("发送结果待核对。", { cause: error })
  }
}
