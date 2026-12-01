import { expect, it, vi } from "vitest"
import { CURRENT_PROTOCOL_VERSION } from "@rzx/client"
import type { DesktopCommandCatalogEntry, DesktopProject } from "@shared/session-types"
import type { DesktopSkillInfo } from "@shared/skill-types"
import { composerDocument } from "@renderer/stores/desktop-session/composer-document"
import { NEW_CONVERSATION_SCOPE } from "@renderer/stores/desktop-session/composer-draft-state"
import { SidebarQuery } from "@renderer/stores/desktop-session/sidebar-query"
import { prepareSkillConversation } from "../skill-quick-start"

const project: DesktopProject = {
  id: "client",
  name: "Client",
  path: "D:/Client",
  lastOpenedAt: 0,
  available: true,
}
const skill: DesktopSkillInfo = {
  id: "release-project",
  name: "release",
  path: "D:/Client/.vykor/skills/release/SKILL.md",
  description: "Release",
  content: "# Release",
  source: "project",
  readOnly: false,
  projectPath: project.path,
}

function trialState() {
  return {
    projects: [project],
    selectedProject: null,
    selectProject: vi.fn(async () => {}),
    startNewConversation: vi.fn(async () => {}),
    setGoalMode: vi.fn(),
    setComposerDraftDocument: vi.fn(),
    composerDraftsByScope: {
      [NEW_CONVERSATION_SCOPE]: {
        document: composerDocument([{ type: "text", text: "未完成的草稿" }]),
        attachments: [],
      },
    },
  }
}

function commandCatalog(commands: DesktopCommandCatalogEntry[]) {
  const requests: URL[] = []
  const query = new SidebarQuery(async input => {
    const url = new URL(String(input))
    if (url.pathname === "/capabilities") return Response.json({
      serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: { ordinarySessionOperations: 1 },
    })
    requests.push(url)
    if (url.pathname !== "/session-sidebar/composer-catalog" || url.searchParams.get("projectId") !== project.id)
      return Response.json({ error: "项目不可用" }, { status: 403 })
    return Response.json({ commands, plugins: [] })
  })
  const client = query.connect({ baseUrl: "http://127.0.0.1:4310", token: "vks1_" + "a".repeat(64) })
  return { requests, listCommands: async (projectId?: string) => (await client.composerCatalog({ projectId })).commands }
}

it("inserts the chosen copy into a new conversation in its project and preserves the draft", async () => {
  const state = trialState()
  const command: DesktopCommandCatalogEntry = {
    kind: "template",
    name: "release",
    skillName: "release",
    path: skill.path,
  }
  const catalog = commandCatalog([command])

  await prepareSkillConversation(skill, () => state, catalog.listCommands)

  expect(catalog.requests.map(url => url.pathname + url.search)).toEqual(["/session-sidebar/composer-catalog?projectId=client"])
  expect(state.selectProject).toHaveBeenCalledWith(project)
  expect(state.startNewConversation).toHaveBeenCalledOnce()
  expect(state.setComposerDraftDocument).toHaveBeenCalledWith(
    NEW_CONVERSATION_SCOPE,
    composerDocument([
      { type: "skill", name: "release", path: skill.path },
      { type: "text", text: " 未完成的草稿" },
    ])
  )
})

it("keeps the current draft when the command catalog exposes a different copy", async () => {
  const state = trialState()
  const alternative: DesktopCommandCatalogEntry = {
    kind: "template",
    name: "release",
    skillName: "release",
    path: "D:/personal/skills/release/SKILL.md",
  }
  await expect(
    prepareSkillConversation(
      skill,
      () => state,
      commandCatalog([alternative]).listCommands
    )
  ).rejects.toThrow(/无法调用这份技能/)
  expect(state.selectProject).not.toHaveBeenCalled()
  expect(state.startNewConversation).not.toHaveBeenCalled()
  expect(state.setComposerDraftDocument).not.toHaveBeenCalled()
})
