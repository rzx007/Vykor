import type { OrdinarySessionCreation } from "@rzx/client"
import type { SidebarConnection } from "./sidebar-query"

export interface TemporarySessionRequest {
  sessionID: string
  libraryID: string
  clientID: string
  parentSessionID?: string
  projectId?: string
}

export async function checkTemporaryOwner(connection: SidebarConnection, request: TemporarySessionRequest, signal?: AbortSignal): Promise<void> {
  const access = await connection.writeAccess({ signal })
  if (!access.clientID) throw new Error("临时聊天需要新版 daemon 提供客户端身份。")
  if (access.libraryID !== request.libraryID || access.clientID !== request.clientID)
    throw new Error("原临时聊天的会话库或客户端身份已变化，原请求已保留，不会自动重建。")
}

export async function createOwnedTemporary(
  connection: SidebarConnection,
  request: TemporarySessionRequest,
  retry: boolean,
  signal?: AbortSignal,
): Promise<OrdinarySessionCreation> {
  await checkTemporaryOwner(connection, request, signal)
  const options = { signal }
  if (retry) {
    const known = await connection.temporaryStatus(request, options)
    if (known.status === "created") return known
    if (known.status !== "unknown") throw new Error("原临时聊天已关闭或正在销毁，不能重新创建。")
  }
  signal?.throwIfAborted()
  return request.parentSessionID
    ? connection.forkSideChat({ ...request, parentSessionID: request.parentSessionID }, options)
    : connection.createTemporary({ ...request, projectId: request.projectId! }, options)
}

export async function closeOwnedTemporary(
  connection: SidebarConnection,
  request: TemporarySessionRequest,
  signal?: AbortSignal,
): Promise<void> {
  await checkTemporaryOwner(connection, request, signal)
  const options = { signal }
  const status = await connection.temporaryStatus(request, options)
  if (status.status === "destroyed") return
  if (status.status !== "created") throw new Error("临时聊天的关闭结果仍待核对。")
  await connection.destroyTemporary(request, options)
}
