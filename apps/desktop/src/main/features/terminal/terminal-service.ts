import type { WebContents } from "electron"
import { IncompatibleProtocolError, VykorApiError, type VykorClient } from "@rzx/client"
import type {
  TerminalCreateRequest,
  TerminalReadRequest,
  TerminalReadResult,
  TerminalResizeRequest,
  TerminalSessionInfo,
  TerminalWriteRequest,
} from "@vykor/protocol"

import { IpcEvents } from "../../../shared/ipc-channels"
import { getDesktopPreferences } from "../settings/desktop-preferences"
import { desktopSessionService } from "../session/session-service"
import { desktopTerminalSettingsService } from "../settings/terminal-settings-service"

interface TerminalSubscription {
  controller: AbortController
  release(): void
}
type TerminalResource = VykorClient["terminal"]

class DesktopTerminalService {
  private readonly subscriptions = new Map<number, TerminalSubscription>()
  private readonly replacements = new WeakMap<VykorClient, Promise<VykorClient>>()
  private generation = 0

  constructor() {
    desktopSessionService.onDaemonInvalidated(() => { void this.dispose() })
  }

  async create(
    webContents: WebContents,
    input: TerminalCreateRequest
  ): Promise<TerminalSessionInfo> {
    const preferences = getDesktopPreferences()
    const terminalSettings = preferences.terminal
    const next: TerminalCreateRequest = {
      ...input,
      shellPreferences: {
        nativeId: preferences.defaultTerminalShellId ?? undefined,
        native: terminalSettings?.customShell ?? undefined,
        wsl: terminalSettings?.wslShell
          ? { executable: terminalSettings.wslShell, args: terminalSettings.wslShellArgs }
          : undefined,
        ...input.shellPreferences,
      },
      env: { ...desktopTerminalSettingsService.launchEnvironment(), ...input.env },
    }
    return this.writeOnce(webContents, (client) => client.create(next))
  }

  async write(webContents: WebContents, input: TerminalWriteRequest): Promise<void> {
    await this.writeOnce(webContents, (client) => client.write(input))
  }

  async resize(webContents: WebContents, input: TerminalResizeRequest): Promise<void> {
    await this.writeOnce(webContents, (client) => client.resize(input))
  }

  async read(webContents: WebContents, input: TerminalReadRequest): Promise<TerminalReadResult> {
    return this.readWithRetry(webContents, (client) => client.read(input))
  }

  async kill(webContents: WebContents, terminalId: string): Promise<void> {
    await this.writeOnce(webContents, (client) => client.close({ terminalId }))
  }

  async list(webContents: WebContents): Promise<TerminalSessionInfo[]> {
    return this.readWithRetry(webContents, (client) => client.list())
  }

  async dispose(): Promise<void> {
    this.generation++
    for (const subscription of this.subscriptions.values()) subscription.release()
  }

  private ensureSubscription(webContents: WebContents, terminal: TerminalResource): void {
    if (webContents.isDestroyed() || this.subscriptions.has(webContents.id)) return
    const controller = new AbortController()
    const release = () => {
      controller.abort()
      webContents.removeListener("destroyed", release)
      if (this.subscriptions.get(webContents.id)?.controller === controller)
        this.subscriptions.delete(webContents.id)
    }
    this.subscriptions.set(webContents.id, { controller, release })
    webContents.once("destroyed", release)
    void this.pumpEvents(webContents, terminal, controller.signal).finally(release)
  }

  private async pumpEvents(webContents: WebContents, terminal: TerminalResource, signal: AbortSignal): Promise<void> {
    try {
      for await (const event of terminal.subscribeEvents({ signal })) {
        if (signal.aborted || webContents.isDestroyed()) return
        if (event.type === "data") webContents.send(IpcEvents.terminalData, event)
        else if (event.type === "status") webContents.send(IpcEvents.terminalStatus, event)
        else if (event.type === "exit") webContents.send(IpcEvents.terminalExit, event)
        else if (event.type === "error") webContents.send(IpcEvents.terminalError, event)
      }
    } catch (error) {
      if (!signal.aborted && !webContents.isDestroyed()) {
        console.error("[terminal] event stream failed", error)
      }
    }
  }

  private async readWithRetry<T>(webContents: WebContents, operation: (client: TerminalResource) => Promise<T>): Promise<T> {
    const read = async (client: VykorClient): Promise<T> => {
      const generation = this.generation
      this.ensureSubscription(webContents, client.terminal)
      const result = await operation(client.terminal)
      if (generation !== this.generation) throw new Error("终端连接已变化，请重新读取。")
      return result
    }
    const client = await desktopSessionService.agentClient().catch((error: unknown) => {
      if (!isConnectionFailure(error)) throw error
      return desktopSessionService.refreshAgentClient()
    })
    try {
      return await read(client)
    } catch (error) {
      if (!isConnectionFailure(error)) throw error
      let replacement = this.replacements.get(client)
      if (!replacement) {
        replacement = Promise.resolve().then(() => desktopSessionService.refreshAgentClient())
        this.replacements.set(client, replacement)
      }
      return await read(await replacement)
    }
  }

  private async writeOnce<T>(webContents: WebContents, operation: (client: TerminalResource) => Promise<T>): Promise<T> {
    const { terminal } = await desktopSessionService.agentClient()
    const generation = this.generation
    this.ensureSubscription(webContents, terminal)
    try {
      const result = await operation(terminal)
      if (generation !== this.generation) throw new Error("终端连接已变化。")
      return result
    } catch (error) {
      if (error instanceof IncompatibleProtocolError ||
        error instanceof VykorApiError && error.status >= 400 && error.status < 500) throw error
      throw new Error("终端操作结果待核对。请先检查终端列表或原终端的输出。", { cause: error })
    }
  }
}

export const desktopTerminalService = new DesktopTerminalService()

function isConnectionFailure(error: unknown): boolean {
  if (error instanceof VykorApiError) return error.status === 401
  return error instanceof Error && /failed to fetch|fetch failed|ECONNREFUSED|ECONNRESET/i.test(error.message)
}
