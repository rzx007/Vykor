import type { OrdinaryPromptReceipt } from "@rzx/client"
import type { SidebarConnection } from "./sidebar-query"
import type { PendingPromptSubmission } from "./types"

export async function submitOrdinaryPrompt(
  connection: Pick<SidebarConnection, "prompt" | "reconcilePrompt" | "writeAccess">,
  pending: PendingPromptSubmission,
  options: { retry: boolean; save(): boolean | Promise<boolean>; signal?: AbortSignal }
): Promise<OrdinaryPromptReceipt> {
  if (!pending.libraryID) throw new Error("发送记录缺少原会话库身份。")
  const input = {
    libraryID: pending.libraryID, sessionID: pending.sessionId, inputID: pending.id,
    items: pending.items, delivery: pending.delivery, expectedActiveRunId: pending.expectedActiveRunId,
  }
  const request = { signal: options.signal }
  if (options.retry) {
    try {
      const result = await connection.reconcilePrompt(input, request)
      if (result.status === "admitted") return result
      if (result.status !== "not_admitted") throw new Error("daemon 尚无足够记录。")
    } catch (error) {
      throw new Error("发送结果仍待核对，请连接原会话库后重试。", { cause: error })
    }
  }
  const access = await connection.writeAccess(request)
  if (access.libraryID !== pending.libraryID || !access.operations.includes("prompt"))
    throw new Error("当前连接未开放普通会话发送，原发送记录已保留。")
  if (!await options.save()) throw new Error("无法保存发送记录，本次未提交。")
  try {
    return await connection.prompt(input, request)
  } catch (error) {
    throw new Error("发送结果待核对。", { cause: error })
  }
}
