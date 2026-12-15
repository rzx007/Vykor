import { isRetryableSessionConnectionError } from "@shared/session-types"
import type { OrdinaryPromptReceipt } from "@rzx/client"
import type { SidebarConnection } from "./sidebar-query"
import type { PendingPromptSubmission } from "./types"

export function ordinaryPromptInput(pending: PendingPromptSubmission) {
  if (!pending.recovery && !pending.libraryID)
    throw new Error("无法恢复这条消息，请返回原聊天重试。")
  return {
    ...(pending.recovery
      ? { recovery: pending.recovery }
      : { libraryID: pending.libraryID, clientID: pending.clientID }),
    sessionID: pending.sessionId,
    inputID: pending.id,
    items: pending.browserAnnotationContext
      ? [...pending.items, { type: "text" as const, text: pending.browserAnnotationContext }]
      : pending.items,
    delivery: pending.delivery,
    expectedActiveRunId: pending.expectedActiveRunId,
    interactiveUiEnabled: pending.interactiveUiEnabled,
    ...(pending.pluginAppContextIds?.length ? { appContextIDs: pending.pluginAppContextIds } : {}),
    ...(pending.attachments.length
      ? {
          attachments: pending.attachments.map(({ assetId, intent, displayName }) => ({
            assetId,
            intent,
            displayName,
          })),
          attachmentDraftIDs: pending.draftAttachmentIds,
        }
      : {}),
  }
}

export async function submitOrdinaryPrompt(
  connection: Pick<SidebarConnection, "prepare" | "prompt" | "reconcilePrompt" | "writeAccess">,
  pending: PendingPromptSubmission,
  options: {
    retry: boolean
    save(): boolean | Promise<boolean>
    assertCurrent?(): void
    prepareAppContexts?(): Promise<string>
    signal?: AbortSignal
  }
): Promise<OrdinaryPromptReceipt> {
  const input = await connection.prepare(ordinaryPromptInput(pending), { signal: options.signal })
  pending.recovery = input.recovery
  const request = { signal: options.signal }
  if (options.retry) {
    try {
      const result = await connection.reconcilePrompt(input, request)
      if (result.status === "admitted") return result
      if (result.status !== "not_admitted") throw new Error("daemon 尚无足够记录。")
    } catch (error) {
      throw new Error("连接尚未恢复，请稍后重试。", { cause: error })
    }
  }
  if (!(await options.save())) throw new Error("无法保存发送记录，本次未提交。")
  options.assertCurrent?.()
  options.signal?.throwIfAborted()
  const access = await connection.writeAccess(request)
  if (!access.operations.includes("prompt") || !access.operations.includes("prompt.reconcile"))
    throw new Error("当前连接无法发送消息，草稿已保留。")
  let appContextCaptureID: string | undefined
  if (input.appContextIDs?.length) {
    if (!options.prepareAppContexts) throw new Error("插件上下文的宿主授权已失效，原草稿已保留。")
    appContextCaptureID = await options.prepareAppContexts()
    options.signal?.throwIfAborted()
  }
  options.assertCurrent?.()
  try {
    return await connection.prompt(
      { ...input, ...(appContextCaptureID ? { appContextCaptureID } : {}) },
      request
    )
  } catch (error) {
    if (isRetryableSessionConnectionError(error) && !options.signal?.aborted) {
      options.assertCurrent?.()
      const receipt = await connection.reconcilePrompt(input, request).catch(() => undefined)
      if (receipt?.status === "admitted") return receipt
    }
    throw new Error("暂时无法确认消息是否送达，请重试。", { cause: error })
  }
}
