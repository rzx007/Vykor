import { IncompatibleProtocolError, VykorApiError, type VykorClient } from "@rzx/client"
import type { TerminalCreateRequest, TerminalSessionInfo } from "@vykor/protocol"
import { getDesktopPreferences } from "../settings/desktop-preferences"
import { desktopTerminalSettingsService } from "../settings/terminal-settings-service"

/** Device-protected environment values are decrypted only in Main during native setup. */
export async function createDesktopTerminal(
  client: Pick<VykorClient, "session" | "terminal">,
  input: TerminalCreateRequest,
  libraryID: string,
  signal: AbortSignal
): Promise<TerminalSessionInfo> {
  signal.throwIfAborted()
  if ((await client.session.library({ signal })) !== libraryID)
    throw new Error("终端连接已变化，请重新确认启动目标。")
  signal.throwIfAborted()
  const preferences = getDesktopPreferences()
  const settings = preferences.terminal
  const options: TerminalCreateRequest = {
    ...input,
    shellPreferences: {
      nativeId: preferences.defaultTerminalShellId ?? undefined,
      native: settings?.customShell ?? undefined,
      wsl: settings?.wslShell
        ? { executable: settings.wslShell, args: settings.wslShellArgs }
        : undefined,
      ...input.shellPreferences,
    },
    env: { ...desktopTerminalSettingsService.launchEnvironment(), ...input.env },
  }
  signal.throwIfAborted()
  try {
    return await client.terminal.create(options, { signal })
  } catch (error) {
    if (
      error instanceof IncompatibleProtocolError ||
      (error instanceof VykorApiError && error.status >= 400 && error.status < 500)
    )
      throw error
    throw new Error("终端操作结果待核对。请先检查终端列表或原终端的输出。", { cause: error })
  }
}
