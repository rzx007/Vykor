import { stat } from "node:fs/promises"

import {
  type AdmitClientPromptInput,
  type VykorClient,
} from "@rzx/client"
import { INTERACTIVE_UI_REPLY_FORMAT } from "@vykor/protocol"
import type { DevelopmentResource } from "@vykor/daemon-admin/workspace"
import type { ProjectResource } from "./project-resource"

import type {
  CheckoutDesktopProjectBranchInput,
  CreateDesktopProjectBranchInput,
  DesktopProject,
  DesktopProjectDetails,
  InterruptDesktopSessionInput,
  PinDesktopProjectInput,
  RenameDesktopProjectInput,
  ReplyDesktopPermissionInput,
  SetDefaultDesktopProjectShellInput,
  SendDesktopPromptInput,
} from "@shared/session-types"
import { execGit, listLocalBranches, parseCurrentBranch, requireGitBranchName, toDesktopProject } from "./project-operations-support"
import {
  hasPromptItems,
  normalizePromptAttachments,
  requirePermissionMode,
  requirePromptItems,
  requireString,
  resolveProviderForModel,
  resolveRequiredPath,
} from "./session-operation-input"
import { app } from "electron"

type ProjectClient = { projects: ProjectResource }
type ProjectInspectionClient = ProjectClient & { development: Pick<DevelopmentResource, "getGitBranch"> }
type SessionsClient = Pick<VykorClient, "sessions">


export { toDesktopProject } from "./project-operations-support"
export {
  requirePermissionMode,
  requireString,
  resolveProviderForModel,
  resolveRequiredPath,
} from "./session-operation-input"


export class SessionOperations {
  async readLocalProjectDirectory(inputPath: string) {
    const path = resolveRequiredPath(inputPath)
    try {
      const branches = await listLocalBranches(path)
      const branch = await execGit(path, ["symbolic-ref", "--quiet", "--short", "HEAD"])
        .then(({ stdout }) => stdout.trim() || null, () => null)
      return { path, git: true, branch, branches }
    } catch {
      return { path, git: false, branch: null, branches: [] }
    }
  }

  async inspectProject(
    client: ProjectInspectionClient,
    inputPath: string
  ): Promise<DesktopProjectDetails> {
    const path = resolveRequiredPath(inputPath)
    const info = await stat(path)
    if (!info.isDirectory()) throw new Error("选择的项目路径不是目录。")

    const project = await toDesktopProject(await client.projects.inspect(path))
    let git = false
    let branch: string | null = null
    let branches: string[] = []
    try {
      await execGit(path, ["rev-parse", "--show-toplevel"])
      git = true
      try {
        branch = parseCurrentBranch(await client.development.getGitBranch({ cwd: path }))
      } catch {
        branch = null
      }
      try {
        branches = await listLocalBranches(path)
      } catch {
        branches = []
      }
    } catch {
      git = false
      branch = null
      branches = []
    }

    return { project, git, branch, branches }
  }

  async checkoutProjectBranch(
    client: ProjectInspectionClient,
    input: CheckoutDesktopProjectBranchInput
  ): Promise<DesktopProjectDetails> {
    const path = resolveRequiredPath(input.path)
    const branch = requireGitBranchName(input.branch)
    await execGit(path, ["switch", branch])
    return await this.inspectProject(client, path)
  }

  async createProjectBranch(
    client: ProjectInspectionClient,
    input: CreateDesktopProjectBranchInput
  ): Promise<DesktopProjectDetails> {
    const path = resolveRequiredPath(input.path)
    const { gitSettingsService } = await import("../settings/git-settings-service")
    const branch = requireGitBranchName(await gitSettingsService.uniqueBranch(path, input.branch))
    await execGit(path, ["check-ref-format", "--branch", branch])
    await execGit(path, ["switch", "-c", branch])
    return await this.inspectProject(client, path)
  }

  async renameProject(
    client: ProjectClient,
    input: RenameDesktopProjectInput
  ): Promise<DesktopProject> {
    const name = requireString(input.name, "项目名称")
    return await toDesktopProject(await client.projects.rename(input.projectId, name))
  }

  async setProjectPinned(
    client: ProjectClient,
    input: PinDesktopProjectInput
  ): Promise<DesktopProject> {
    return await toDesktopProject(await client.projects.setPinned(input.projectId, input.pinned))
  }

  async setProjectDefaultShell(
    client: ProjectClient,
    input: SetDefaultDesktopProjectShellInput
  ): Promise<DesktopProject> {
    return await toDesktopProject(
      await client.projects.setDefaultShell(input.projectId, input.shell)
    )
  }

  async removeProject(client: ProjectClient, projectId: string): Promise<void> {
    await client.projects.archive(requireString(projectId, "Project ID"))
  }

  async resolveProjectDirectory(
    client: ProjectClient,
    projectIdInput: string
  ): Promise<string> {
    const projectId = requireString(projectIdInput, "Project ID")
    const project = (await client.projects.list()).find((item) => item.id === projectId)
    if (!project) throw new Error(`Project ${projectId} does not exist.`)

    const info = await stat(project.path)
    if (!info.isDirectory()) throw new Error(`Project ${project.name} directory is unavailable.`)
    return project.path
  }

  async sendPrompt(
    client: { sessions: Pick<VykorClient["sessions"], "admitPrompt"> },
    input: SendDesktopPromptInput,
  ): Promise<void> {
    const id = requireString(input.id, "输入 ID")
    const sessionId = requireString(input.sessionId, "会话 ID")
    if (input.delivery !== undefined && input.delivery !== "queue" && input.delivery !== "steer")
      throw new Error("消息发送方式无效。")
    if (input.delivery === "steer") requireString(input.expectedActiveRunId, "当前 Run ID")
    else if (input.expectedActiveRunId !== undefined) throw new Error("排队消息无需指定当前 Run。")
    const items = requirePromptItems(input.items)
    const attachments = normalizePromptAttachments(input.attachments, true)
    if (!hasPromptItems(items) && attachments.length === 0) {
      throw new Error("消息内容和附件不能同时为空。")
    }
    const request: AdmitClientPromptInput = {
      id,
      items,
      attachments,
      delivery: input.delivery ?? "queue",
      ...(input.expectedActiveRunId === undefined ? {} : { expectedActiveRunId: input.expectedActiveRunId }),
      metadata: {
        ...(input.delivery !== "steer" && input.interactiveUiEnabled === true
          ? { replyPresentation: INTERACTIVE_UI_REPLY_FORMAT }
          : {}),
        origin: {
          client: "desktop",
          component: "composer",
          action: "append_prompt",
        },
      },
    }
    await client.sessions.admitPrompt(sessionId, request)
  }

  async interruptSession(
    client: SessionsClient,
    input: InterruptDesktopSessionInput
  ): Promise<void> {
    const sessionId = requireString(input.sessionId, "会话 ID")
    const expectedRunId =
      input.expectedRunId === undefined
        ? undefined
        : requireString(input.expectedRunId, "预期运行 ID")
    await client.sessions.interrupt(sessionId, {
      ...(expectedRunId ? { expectedRunId } : {}),
    })
  }

  async replyPermission(
    client: Pick<VykorClient, "permissions">,
    input: ReplyDesktopPermissionInput,
    signal: AbortSignal,
  ): Promise<void> {
    const permissionId = requireString(input.permissionId, "权限请求 ID")
    await client.permissions.reply(permissionId, {
      status: input.status,
      decision: input.decision ?? "once",
      clientId: "desktop",
      ...(input.answer !== undefined ? { answer: input.answer } : {}),
    }, { signal })
  }

}
