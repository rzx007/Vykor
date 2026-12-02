import { IncompatibleProtocolError, VykorApiError, type VykorClient } from "@rzx/client"
import type { TerminalCreateRequest, TerminalSessionInfo } from "@vykor/protocol"
import { getDesktopPreferences } from "../settings/desktop-preferences"
import { desktopTerminalSettingsService } from "../settings/terminal-settings-service"

/** Device-protected environment values are decrypted only in Main during native setup. */
export async function createDesktopTerminal(
  client: Pick<VykorClient, "session" | "terminal">,
  input: TerminalCreateRequest,
  libraryID: string,
  signal: AbortSignal,
  restrictedClient?: Pick<VykorClient, "session" | "sessions">
): Promise<TerminalSessionInfo> {
  signal.throwIfAborted()
  if ((await client.session.library({ signal })) !== libraryID)
    throw new Error("终端连接已变化，请重新确认启动目标。")
  signal.throwIfAborted()
  if (restrictedClient) {
    const scope = input?.scope
    const projectID =
      scope?.kind === "project" && typeof scope.projectId === "string"
        ? scope.projectId
        : scope?.kind === "session" && typeof scope.sessionId === "string"
          ? (
              await restrictedClient.sessions.getState(scope.sessionId, {
                signal,
                partView: "summary",
              })
            ).session.projectId
          : undefined
    const projects = projectID ? await restrictedClient.session.projects({ signal }) : []
    if (!projects.some((project) => project.id === projectID))
      throw new Error("当前窗口未获准在此项目启动终端。")
    signal.throwIfAborted()
  }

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
