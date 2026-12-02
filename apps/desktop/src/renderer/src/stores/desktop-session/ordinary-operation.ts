import type { SessionWriteOperation } from "@vykor/protocol"
import type { SessionReadAccess } from "./session-observation"
import { sidebarQuery, type SidebarConnection } from "./sidebar-query"
import { closeOwnedTemporary } from "./ordinary-temporary"

/** Capture the connection and optional view lifetime before awaiting any request. */
export async function ordinarySessionWrite<T>(
  sessionID: string,
  _operation: SessionWriteOperation,
  expected: { recovery?: string; access?: SessionReadAccess; isCurrent?: () => boolean },
  submit: (
    connection: SidebarConnection,
    input: { sessionID: string; recovery?: string },
    options: { signal: AbortSignal }
  ) => Promise<T>
): Promise<T> {
  const connection = expected.access?.connection ?? sidebarQuery.connection
  if (!connection || (expected.access && expected.access.sessionID !== sessionID))
    throw new Error("请重新连接原会话库。")
  const signal = expected.access?.signal ?? connection.signal
  const assertCurrent = () => {
    signal.throwIfAborted()
    if (sidebarQuery.connection !== connection || (expected.isCurrent && !expected.isCurrent()))
      throw new Error("会话已切换。")
  }
  assertCurrent()
  return submit(
    connection,
    { sessionID, recovery: expected.recovery ?? expected.access?.recovery },
    { signal }
  )
}

export function destroyOwnedTemporary(
  sessionID: string,
  expected: { recovery?: string; access?: SessionReadAccess; isCurrent?: () => boolean },
  parentSessionID?: string
): Promise<void> {
  return ordinarySessionWrite(
    sessionID,
    "auxiliary.destroy",
    expected,
    async (connection, target, options) => {
      await closeOwnedTemporary(connection, { ...target, parentSessionID }, options.signal)
    }
  )
}
