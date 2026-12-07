import { readSessionRuntimeConfig, type VykorClient } from "@rzx/client"
import type {
  DesktopBootstrapData,
  DesktopPermissionMode,
  DesktopWorkMode,
  DesktopProject,
  DesktopSessionRecord,
  DesktopWorkspaceMode,
} from "@shared/session-types"
import { isChannelSessionMetadata } from "@shared/channel-types"

import { sidebarQuery } from "./sidebar-query"
import type { DesktopSessionState, DesktopStoreContext } from "./types"

export async function withProjectClient<T>(operation: (
  projects: VykorClient["projects"],
  signal: AbortSignal
) => Promise<T>): Promise<T> {
  const connection = sidebarQuery.connection
  if (!connection?.platform) throw new Error("后台尚未连接，请在连接恢复后重试。")
  const result = await operation(connection.platform.projects, connection.signal)
  connection.signal.throwIfAborted()
  return result
}

export async function resolveProjectForSession(
  project: DesktopProject,
  set: DesktopStoreContext["set"]
): Promise<DesktopProject> {
  if (!project.localOnly) return project
  const { project: registered } = await withProjectClient((projects, signal) => projects.inspect({ path: project.path }, { signal }))
  set((state) => ({ projects: upsertProject(state.projects, registered) }))
  return registered
}

/** 会话是否属于 IM 渠道（含旧会话；fork 出的普通会话不算）。 */
export function isChannelSession(session: DesktopSessionRecord): boolean {
  return isChannelSessionMetadata(session.metadata ?? {})
}

/**
 * 历史列表只展示顶层会话。
 *
 * 子代理会话（daemon 投影出的 child session）带 `parentId`，服务端 `sessions.list`
 * 默认已过滤掉；这里同步拦掉 Activity 推送带来的同类会话，避免它们混进侧边栏。
 */
export function isTopLevelSession(session: DesktopSessionRecord): boolean {
  return !session.parentId && session.storage !== "memory"
}

export function upsertProject(
  projects: DesktopProject[],
  project: DesktopProject
): DesktopProject[] {
  const existingIndex = projects.findIndex((item) => samePath(item.path, project.path))
  const nextProjects =
    existingIndex === -1
      ? [project, ...projects]
      : projects.map((item, index) => (index === existingIndex ? project : item))

  return nextProjects.sort((a, b) => {
    const aPinnedAt = a.pinnedAt ?? 0
    const bPinnedAt = b.pinnedAt ?? 0
    const pinGroupDifference = Number(Boolean(bPinnedAt)) - Number(Boolean(aPinnedAt))
    return pinGroupDifference || (aPinnedAt && bPinnedAt ? bPinnedAt - aPinnedAt : 0)
  })
}

export function upsertSession(
  sessions: DesktopSessionRecord[],
  session: DesktopSessionRecord
): DesktopSessionRecord[] {
  return sortSessions([session, ...sessions.filter((item) => item.id !== session.id)])
}

export function sortSessions(sessions: DesktopSessionRecord[]): DesktopSessionRecord[] {
  return [...sessions].sort((a, b) => {
    const pinDifference = sessionPinnedAt(b) - sessionPinnedAt(a)
    return pinDifference || b.updatedAt - a.updatedAt
  })
}

export function isSessionPinned(session: DesktopSessionRecord): boolean {
  return sessionPinnedAt(session) > 0
}

export function resolveInitialProject(
  data: DesktopBootstrapData,
  current: DesktopProject | null,
  workspaceMode: DesktopWorkspaceMode
): DesktopProject | null {
  if (workspaceMode === "outside_project") return null
  if (current?.localOnly) return current
  if (current) {
    const match = data.projects.find((project) => samePath(project.path, current.path))
    if (match) return match
  }
  return data.projects[0] ?? null
}

export function resolveSessionWorkspace(
  projects: DesktopProject[],
  session: DesktopSessionRecord
): Pick<
  DesktopSessionState,
  | "workspaceMode"
  | "selectedProject"
  | "selectedProjectGit"
  | "selectedProjectGitCheckedAt"
  | "branch"
  | "branches"
> {
  if (
    isChannelSession(session) ||
    session.workspaceMode === "outside_project" ||
    !session.projectId
  ) {
    return {
      workspaceMode: "outside_project",
      selectedProject: null,
      selectedProjectGit: false,
      selectedProjectGitCheckedAt: null,
      branch: null,
      branches: [],
    }
  }
  const project =
    projects.find((item) => item.id === session.projectId) ??
    projects.find((item) => samePath(item.path, session.cwd)) ??
    projectFromSession(session)
  return {
    workspaceMode: "project",
    selectedProject: project,
    selectedProjectGit: false,
    selectedProjectGitCheckedAt: null,
    branch: null,
    branches: [],
  }
}

export function sessionPermissionMode(
  session: DesktopSessionRecord,
  fallback: DesktopPermissionMode = "ask"
): DesktopPermissionMode {
  return sessionModes(session, fallback).approvalMode ?? fallback
}

export function latestSessionRecord(
  stored: DesktopSessionRecord | undefined,
  viewed: DesktopSessionRecord | undefined
): DesktopSessionRecord | undefined {
  // Equal timestamps keep immediate RPC feedback until the stream catches up.
  return stored && (!viewed || stored.updatedAt >= viewed.updatedAt) ? stored : viewed
}

export function sessionWorkMode(session: DesktopSessionRecord): DesktopWorkMode {
  return sessionModes(session, "ask").workMode ?? "execute"
}

export function canResumeLegacyPlanSession(session: DesktopSessionRecord): boolean {
  return (
    session.status !== "archived" &&
    session.metadata.scheduledTask === undefined &&
    session.metadata.childId === undefined &&
    session.metadata.origin !== "child_session" &&
    sessionWorkMode(session) === "plan"
  )
}

function sessionModes(session: DesktopSessionRecord, approvalMode: DesktopPermissionMode) {
  const value = session.metadata["runtime"]
  const runtime = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const model = typeof runtime.model === "string" && runtime.model.trim() ? runtime.model : session.model
  return readSessionRuntimeConfig({
    ...session,
    metadata: { ...session.metadata, runtime: { ...runtime, model } },
  }, { approvalMode, workMode: "execute" })
}

export function sessionEffort(session: DesktopSessionRecord): string | null {
  const runtime = session.metadata["runtime"]
  if (!runtime || typeof runtime !== "object" || Array.isArray(runtime)) return null
  const effort = (runtime as Record<string, unknown>)["effort"]
  return typeof effort === "string" && effort.trim() ? effort.trim() : null
}

export function sessionProvider(
  session: DesktopSessionRecord,
  fallback: string | null = null
): string | null {
  const runtime = session.metadata["runtime"]
  if (!runtime || typeof runtime !== "object" || Array.isArray(runtime)) return fallback
  const provider = (runtime as Record<string, unknown>)["provider"]
  return typeof provider === "string" && provider.trim() ? provider.trim() : fallback
}

export function projectFromSession(session: DesktopSessionRecord): DesktopProject {
  const normalized = session.cwd.replace(/[\\/]+$/, "")
  const directoryName = normalized.split(/[\\/]/).pop() || session.cwd
  const title = session.title?.trim()
  // 渠道会话的工作区名用会话标题，避免右侧工具显示 `oc_...-hash` 目录名。
  const name = title && isChannelSession(session) ? title : directoryName
  return {
    id: session.projectId ?? session.cwd,
    name,
    path: session.cwd,
    lastOpenedAt: session.updatedAt,
    ...(typeof session.metadata["defaultShell"] === "string"
      ? { defaultShell: session.metadata["defaultShell"] }
      : {}),
    available: true,
  }
}

/** 项目外起始页在创建会话前使用的占位工作区，供 slash 命令和右侧面板解析 cwd。 */
export function outsideProjectDraftWorkspace(root: string): DesktopProject {
  const normalized = root.replace(/[\\/]+$/, "")
  return {
    id: "outside-project-draft",
    name: normalized.split(/[\\/]/).pop() || "Vykor",
    path: root,
    lastOpenedAt: 0,
    available: true,
  }
}

export function samePath(left: string, right: string): boolean {
  return normalizePath(left) === normalizePath(right)
}

export function formatSessionTitle(content: string): string {
  const normalized = content.replace(/\s+/g, " ").trim()
  const firstSentence = normalized.match(/^.*?[。！？.!?]/)?.[0] ?? normalized
  return [...firstSentence].slice(0, 20).join("")
}

export function isPlaceholderTitle(title: string): boolean {
  const normalized = title.trim()
  return normalized === "" || normalized === "TUI"
}

function sessionPinnedAt(session: DesktopSessionRecord): number {
  const desktop = session.metadata["desktop"]
  if (!desktop || typeof desktop !== "object" || Array.isArray(desktop)) return 0
  const pinnedAt = (desktop as Record<string, unknown>)["pinnedAt"]
  return typeof pinnedAt === "number" ? pinnedAt : 0
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "").toLocaleLowerCase()
}
