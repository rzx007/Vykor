import { isRetryableSessionConnectionError } from "@shared/session-types"
import { VykorApiError, type OrdinarySessionCreateInput, type OrdinarySessionCreation } from "@rzx/client"
import type { SessionWriteOperation } from "@vykor/protocol"
import type { SidebarConnection } from "./sidebar-query"

export class SessionModelError extends Error {}

export async function createOrdinarySession(
  connection: Pick<SidebarConnection, "create" | "reconcileCreation" | "writeAccess">,
  input: OrdinarySessionCreateInput,
  options: {
    retry: boolean
    save(): boolean | Promise<boolean>
    assertCurrent?(): void
    signal?: AbortSignal
    requiredOperations?: SessionWriteOperation[]
  }
): Promise<OrdinarySessionCreation> {
  const request = { signal: options.signal }
  if (options.retry) {
    try {
      const result = await connection.reconcileCreation(input, request)
      if (result.status === "created") return result
      if (result.status !== "not_created" && result.status !== "preparing")
        throw new Error("创建记录不可用。")
    } catch (error) {
      throw new Error("连接尚未恢复，草稿已保留，请稍后重试。", { cause: error })
    }
  }
  if (!(await options.save())) throw new Error("无法保存草稿，请检查本机存储空间。")
  options.assertCurrent?.()
  const access = await connection.writeAccess(request)
  if (
    !["create" as const, "create.reconcile" as const, ...(options.requiredOperations ?? [])].every(
      (operation) => access.operations.includes(operation)
    )
  )
    throw new Error("当前连接无法新建聊天，草稿已保留。")
  options.assertCurrent?.()
  try {
    return await connection.create(input, request)
  } catch (error) {
    if (error instanceof VykorApiError && error.status === 400) {
      const body = error.body as { code?: string; details?: { field?: string; reason?: string } } | null
      if (body?.code === "invalid_request") {
        if (body.details?.field === "model" && body.details.reason === "unavailable")
          throw new SessionModelError("当前模型不可用，请选择其他模型。", { cause: error })
        if (body.details?.field === "effort" && body.details.reason === "unsupported")
          throw new SessionModelError("当前模型不支持所选推理强度，请重新选择。", { cause: error })
      }
    }
    // 网络中断时只查原请求，不重复创建。正常发送不多发请求。
    if (isRetryableSessionConnectionError(error) && !options.signal?.aborted) {
      options.assertCurrent?.()
      const receipt = await connection.reconcileCreation(input, request).catch(() => undefined)
      if (receipt?.status === "created") return receipt
    }
    throw new Error("暂时无法开始聊天，草稿已保留，请重试。", { cause: error })
  }
}
