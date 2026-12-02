import { mkdir, stat } from "node:fs/promises"
import { shell } from "electron"
import type { VykorClient } from "@rzx/client"
import { desktopSessionService } from "../session/session-service"

interface PersonalizationAccess {
  client: VykorClient
  scopedClient: Pick<VykorClient, "system">
  signal: AbortSignal
}

function assertCurrent({ client, signal }: PersonalizationAccess) {
  signal.throwIfAborted()
  desktopSessionService.assertLocalDaemon(client)
}

async function readProject(projectId: string, access: PersonalizationAccess) {
  if (typeof projectId !== "string" || !projectId.trim()) throw new Error("请选择有效项目。")
  assertCurrent(access)
  const result = await access.scopedClient.system.personalization({ projectId }, { signal: access.signal })
  assertCurrent(access)
  return result
}

export const personalizationManagementService = {
  async openRule(input: { projectId: string; path: string }, access: PersonalizationAccess) {
    const { rules } = await readProject(input?.projectId, access)
    if (!rules.includes(input.path)) throw new Error("这不是当前项目实际加载的指令文件。")
    if (!(await stat(input.path)).isFile()) throw new Error("指令文件不可用。")
    assertCurrent(access)
    const error = await shell.openPath(input.path)
    if (error) throw new Error(error)
  },

  async openDirectory(input: { projectId: string }, access: PersonalizationAccess) {
    const { directory } = await readProject(input?.projectId, access)
    if (!directory) throw new Error("请先选择记忆所属项目。")
    assertCurrent(access)
    await mkdir(directory, { recursive: true })
    assertCurrent(access)
    const error = await shell.openPath(directory)
    if (error) throw new Error(error)
  },
}
