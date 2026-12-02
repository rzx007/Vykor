import { mkdir, stat } from "node:fs/promises"
import { shell } from "electron"
import type { PersonalizationManagementAPI } from "../../../shared/personalization-management-types"
import { desktopSessionService } from "../session/session-service"

export class PersonalizationManagementService implements PersonalizationManagementAPI {
  async snapshot(input: { projectId?: string } = {}) {
    const { system } = await desktopSessionService.agentClient()
    return system.personalization(input)
  }

  async updateConfiguration(input: Parameters<PersonalizationManagementAPI["updateConfiguration"]>[0]) {
    const { system } = await desktopSessionService.agentClient()
    return system.updatePersonalization(input)
  }

  async updateEntry(input: Parameters<PersonalizationManagementAPI["updateEntry"]>[0]) {
    const client = await desktopSessionService.agentClient()
    const { projectId, ...entry } = input
    const { projectPath } = await client.system.personalization({ projectId })
    if (!projectPath) throw new Error("请先选择记忆所属项目。")
    await client.knowledge.updateMemory({ ...entry, cwd: projectPath })
    return client.system.personalization({ projectId })
  }

  async removeEntry(input: Parameters<PersonalizationManagementAPI["removeEntry"]>[0]) {
    const client = await desktopSessionService.agentClient()
    const { projectId, id, expectedRevision } = input
    const { projectPath } = await client.system.personalization({ projectId })
    if (!projectPath || !expectedRevision) throw new Error("请选择具有版本信息的项目记忆。")
    await client.knowledge.removeMemory(id, { cwd: projectPath, expectedRevision })
    return client.system.personalization({ projectId })
  }

  async clearEntries(input: Parameters<PersonalizationManagementAPI["clearEntries"]>[0]) {
    const client = await desktopSessionService.agentClient()
    const { projectId, expectedEntries } = input
    const { projectPath } = await client.system.personalization({ projectId })
    if (!projectPath) throw new Error("请先选择记忆所属项目。")
    await client.knowledge.clearMemory({ cwd: projectPath, expectedEntries })
    return client.system.personalization({ projectId })
  }

  async openRule(input: { projectId: string; path: string }) {
    const client = await desktopSessionService.agentClient()
    const { rules } = await client.system.personalization({ projectId: input.projectId })
    desktopSessionService.assertLocalDaemon(client)
    if (!rules.includes(input.path)) throw new Error("这不是当前项目实际加载的指令文件。")
    if (!(await stat(input.path)).isFile()) throw new Error("指令文件不可用。")
    desktopSessionService.assertLocalDaemon(client)
    const error = await shell.openPath(input.path)
    if (error) throw new Error(error)
  }

  async openDirectory(input: { projectId: string }) {
    const client = await desktopSessionService.agentClient()
    const { directory } = await client.system.personalization({ projectId: input.projectId })
    desktopSessionService.assertLocalDaemon(client)
    if (!directory) throw new Error("请先选择记忆所属项目。")
    await mkdir(directory, { recursive: true })
    desktopSessionService.assertLocalDaemon(client)
    const error = await shell.openPath(directory)
    if (error) throw new Error(error)
  }
}

export const personalizationManagementService = new PersonalizationManagementService()
