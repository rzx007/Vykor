import { VykorApiError, type AdmitClientPromptInput, type VykorClient } from "@rzx/client"
import { INTERACTIVE_UI_REPLY_FORMAT } from "@vykor/protocol"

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
import {
  execGit,
  listLocalBranches,
} from "./project-operations-support"
import { getGitPreferences } from "../settings/git-settings-storage"
import {
  hasPromptItems,
  normalizePromptAttachments,
  requirePromptItems,
  requireString,
  resolveRequiredPath,
} from "./session-operation-input"
import { app } from "electron"

type ProjectClient = Pick<VykorClient, "projects">
type SessionsClient = Pick<VykorClient, "sessions">

export {
  requireString,
  resolveRequiredPath,
} from "./session-operation-input"

export class SessionOperations {
  async readLocalProjectDirectory(inputPath: string) {
    const path = resolveRequiredPath(inputPath)
    try {
      const branches = await listLocalBranches(path)
      const branch = await execGit(path, ["symbolic-ref", "--quiet", "--short", "HEAD"]).then(
        ({ stdout }) => stdout.trim() || null,
        () => null
      )
      return { path, git: true, branch, branches }
    } catch {
      return { path, git: false, branch: null, branches: [] }
    }
  }

  async inspectProject(
    client: ProjectClient,
    inputPath: string
  ): Promise<DesktopProjectDetails> {
    return client.projects.inspect({ path: requireString(inputPath, "项目路径") })
  }

  async checkoutProjectBranch(
    client: ProjectClient,
    input: CheckoutDesktopProjectBranchInput
  ): Promise<DesktopProjectDetails> {
    const path = requireString(input.path, "项目路径")
    const branch = requireString(input.branch, "分支名称")
    return submitBranchChange(() => client.projects.checkoutBranch({ path, branch }))
  }

  async createProjectBranch(
    client: ProjectClient,
    input: CreateDesktopProjectBranchInput
  ): Promise<DesktopProjectDetails> {
    const path = requireString(input.path, "项目路径")
    const name = requireString(input.branch, "分支名称")
    const prefix = getGitPreferences().branchPrefix
    const branch = name.startsWith(prefix) ? name : `${prefix}${name}`
    return submitBranchChange(() => client.projects.createBranch({ path, branch }))
  }

  async renameProject(
    client: ProjectClient,
    input: RenameDesktopProjectInput
  ): Promise<DesktopProject> {
    const name = requireString(input.name, "项目名称")
    return client.projects.rename({ projectId: input.projectId, name })
  }

  async setProjectPinned(
    client: ProjectClient,
    input: PinDesktopProjectInput
  ): Promise<DesktopProject> {
    return client.projects.setPinned(input)
  }

  async setProjectDefaultShell(
    client: ProjectClient,
    input: SetDefaultDesktopProjectShellInput
  ): Promise<DesktopProject> {
    return client.projects.setDefaultShell({ projectId: input.projectId, defaultShell: input.shell })
  }

  async removeProject(client: ProjectClient, projectId: string): Promise<void> {
    await client.projects.archive({ projectId: requireString(projectId, "Project ID") })
  }

  async sendPrompt(
    client: { sessions: Pick<VykorClient["sessions"], "admitPrompt"> },
    input: SendDesktopPromptInput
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
      ...(input.expectedActiveRunId === undefined
        ? {}
        : { expectedActiveRunId: input.expectedActiveRunId }),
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
    signal: AbortSignal
  ): Promise<void> {
    const permissionId = requireString(input.permissionId, "权限请求 ID")
    await client.permissions.reply(
      permissionId,
      {
        status: input.status,
        decision: input.decision ?? "once",
        clientId: "desktop",
        ...(input.answer !== undefined ? { answer: input.answer } : {}),
      },
      { signal }
    )
  }
}

async function submitBranchChange(update: () => Promise<DesktopProjectDetails>): Promise<DesktopProjectDetails> {
  try {
    return await update()
  } catch (error) {
    if (error instanceof VykorApiError && error.status < 500) throw error
    throw new Error("暂未确认分支操作结果，请刷新原项目的分支后再操作。", { cause: error })
  }
}
