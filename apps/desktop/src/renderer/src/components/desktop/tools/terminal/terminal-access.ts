import { IncompatibleProtocolError, VykorApiError, type TerminalCreateRequest, type TerminalEvent, type TerminalReadRequest, type TerminalResizeRequest, type TerminalWriteRequest } from "@rzx/client"
import { useMemo } from "react"
import { useSidebarConnection, type SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"

type Listener = {
  event(value: TerminalEvent): void
  connected(): void
  failed(error: unknown): void
}
type Feed = {
  controller: AbortController
  listeners: Set<Listener>
  connected: boolean
}
const feeds = new WeakMap<SidebarConnection, Feed>()

function subscribe(connection: SidebarConnection, listener: Listener): () => void {
  const terminal = connection.platform!.terminal
  let feed = feeds.get(connection)
  if (!feed) {
    const current: Feed = { controller: new AbortController(), listeners: new Set(), connected: false }
    feed = current
    feeds.set(connection, current)
    const signal = AbortSignal.any([connection.signal, current.controller.signal])
    void (async () => {
      try {
        for await (const event of terminal.subscribeEvents({
          signal,
          onConnected: () => {
            if (signal.aborted) return
            current.connected = true
            for (const item of current.listeners) item.connected()
          },
        })) {
          if (signal.aborted) return
          for (const item of current.listeners) item.event(event)
        }
      } catch (error) {
        if (!signal.aborted) {
          for (const item of current.listeners) item.failed(error)
        }
      } finally {
        if (feeds.get(connection) === current) feeds.delete(connection)
      }
    })()
  }
  const selected = feed
  selected.listeners.add(listener)
  if (selected.connected) listener.connected()
  return () => {
    selected.listeners.delete(listener)
    if (!selected.listeners.size) {
      if (feeds.get(connection) === selected) feeds.delete(connection)
      selected.controller.abort()
    }
  }
}

export function useTerminalAccess() {
  const connection = useSidebarConnection()
  return useMemo(() => {
    if (!connection?.platform || !connection.readAccessId) return
    const { signal, readAccessId: connectionId } = connection
    const { terminal, system } = connection.platform
    const options = { signal }
    return {
      signal,
      environment: () => system.runtimeEnvironment({}, options),
      list: () => terminal.list({}, options),
      get: (terminalId: string) => terminal.get({ terminalId }, options),
      read: (input: TerminalReadRequest) => terminal.read(input, options),
      resize: (input: TerminalResizeRequest) => writeOnce(() => terminal.resize(input, options)),
      write: (input: TerminalWriteRequest) => writeOnce(() => terminal.write(input, options)),
      close: (terminalId: string) => writeOnce(() => terminal.close({ terminalId }, options)),
      onEvents: (listener: Listener) => subscribe(connection, listener),
      async create(input: TerminalCreateRequest) {
        signal.throwIfAborted()
        const libraryID = await connection.library(options)
        signal.throwIfAborted()
        return window.desktop.terminal.create(input, libraryID, connectionId)
      },
    }
  }, [connection])
}

async function writeOnce<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof IncompatibleProtocolError ||
      error instanceof VykorApiError && error.status >= 400 && error.status < 500) throw error
    throw new Error("终端操作结果待核对。请先检查终端列表或原终端的输出。", { cause: error })
  }
}
