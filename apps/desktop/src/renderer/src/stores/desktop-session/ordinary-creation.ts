import type { OrdinarySessionCreateInput, OrdinarySessionCreation } from "@rzx/client"
import type { SessionWriteOperation } from "@vykor/protocol"
import type { SidebarConnection } from "./sidebar-query"

export async function createOrdinarySession(
  connection: Pick<SidebarConnection, "create" | "reconcileCreation" | "writeAccess">,
  input: OrdinarySessionCreateInput,
  options: { retry: boolean; save(): boolean | Promise<boolean>; assertCurrent?(): void; signal?: AbortSignal;
    requiredOperations?: SessionWriteOperation[] },
): Promise<OrdinarySessionCreation> {
  const request = { signal: options.signal }
  if (options.retry) {
    try {
      const result = await connection.reconcileCreation(input, request)
      if (result.status === "created") return result
      if (result.status !== "not_created" && result.status !== "preparing") throw new Error("创建记录不可用。")
    } catch (error) {
      throw new Error("创建结果仍待核对，请连接原会话库后重试。", { cause: error })
    }
  }
  if (!await options.save()) throw new Error("无法保存创建记录，本次未提交。")
  options.assertCurrent?.()
  const access = await connection.writeAccess(request)
  if (access.libraryID !== input.libraryID ||
      !["create" as const, "create.reconcile" as const, ...(options.requiredOperations ?? [])]
        .every(operation => access.operations.includes(operation)))
    throw new Error("当前连接未开放普通会话创建，原创建记录已保留。")
  options.assertCurrent?.()
  try {
    return await connection.create(input, request)
  } catch (error) {
    throw new Error("创建结果待核对。", { cause: error })
  }
}
