import type { SessionWriteOperation } from "@vykor/protocol"
import type { SessionReadAccess } from "./session-observation"
import { sidebarQuery, type SidebarConnection } from "./sidebar-query"
import { closeOwnedTemporary } from "./ordinary-temporary"

/** Capture the connection and optional view lifetime before awaiting any request. */
export async function ordinarySessionWrite<T>(
  sessionID: string,
  operation: SessionWriteOperation,
  expected: { libraryID?: string; clientID?: string; access?: SessionReadAccess; isCurrent?: () => boolean },
  submit: (
    connection: SidebarConnection,
    input: { sessionID: string; libraryID: string },
    options: { signal: AbortSignal },
  ) => Promise<T>,
): Promise<T> {
  const connection = expected.access?.connection ?? sidebarQuery.connection
  if (!connection || expected.access && expected.access.sessionID !== sessionID)
    throw new Error("请重新连接原会话库。")
  const signal = expected.access?.signal ?? connection.signal
  const assertCurrent = () => {
    signal.throwIfAborted()
    if (sidebarQuery.connection !== connection || expected.isCurrent && !expected.isCurrent())
      throw new Error("会话已切换。")
  }
  assertCurrent()
  const originalLibrary = expected.libraryID ?? expected.access?.libraryID ?? connection.libraryID
  if (originalLibrary) return submit(connection, { sessionID, libraryID: originalLibrary }, { signal })
  const access = await connection.writeAccess({ signal })
  assertCurrent()
  if (!access.libraryID || !access.operations.includes(operation))
    throw new Error("当前凭据未获准执行这项会话操作。")
  return submit(connection, { sessionID, libraryID: access.libraryID }, { signal })
}

export function destroyOwnedTemporary(
  sessionID: string,
  expected: { libraryID?: string; clientID?: string; access?: SessionReadAccess; isCurrent?: () => boolean },
  parentSessionID?: string,
): Promise<void> {
  return ordinarySessionWrite(sessionID, "auxiliary.destroy", expected, async (connection, target, options) => {
    const clientID = expected.clientID ?? expected.access?.clientID
    if (!clientID) throw new Error("缺少原临时聊天的客户端身份，请重新打开核对。")
    await closeOwnedTemporary(connection, { ...target, clientID, parentSessionID }, options.signal)
  })
}
