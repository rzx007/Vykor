import { beforeEach, describe, expect, it, vi } from "vitest"

const daemon = vi.hoisted(() => ({
  runtime: {
    listSkills: vi.fn(),
  },
  skills: {
    removeSkill: vi.fn(),
    listSkillMarketplace: vi.fn(),
  },
}))

const refreshedDaemon = vi.hoisted(() => ({
  runtime: {
    listSkills: vi.fn(),
  },
  skills: {
    removeSkill: vi.fn(),
  },
}))

const sessionService = vi.hoisted(() => ({
  agentClient: vi.fn(async () => daemon),
  refreshAgentClient: vi.fn(async () => refreshedDaemon),
}))

vi.mock("../session/session-service", () => ({
  desktopSessionService: sessionService,
}))

import { VykorApiError } from "@rzx/client"
import { DesktopSkillService } from "./skill-service"

const snapshot = {
  skills: [],
  projects: [{ name: "Vykor", path: "D:/code/Vykor" }],
  warnings: [],
}

const mixedSnapshot = {
  warnings: [],
  projects: [
    { name: "Vykor", path: "D:/code/Vykor" },
    { name: "Other", path: "D:/code/other" },
    { name: "x10", path: "D:/managed/workspaces/2026-09-09/x10" },
  ],
  skills: [
    {
      id: "builtin",
      name: "builtin",
      description: "built in",
      content: "builtin",
      path: "",
      source: "bundled",
      readOnly: true,
    },
    {
      id: "current-project",
      name: "current-project",
      description: "current project",
      content: "project",
      path: "D:/code/Vykor/.vykor/skills/current/SKILL.md",
      source: "project",
      readOnly: false,
      projectPath: "D:/code/Vykor",
      projectName: "Vykor",
    },
    {
      id: "current-agent",
      name: "current-agent",
      description: "current agent",
      content: "agent",
      path: "D:/code/Vykor/.agents/skills/current/SKILL.md",
      source: "agent",
      readOnly: true,
      projectPath: "D:/code/Vykor",
      projectName: "Vykor",
    },
    {
      id: "other-project",
      name: "other-project",
      description: "other project",
      content: "other",
      path: "D:/code/other/.vykor/skills/other/SKILL.md",
      source: "project",
      readOnly: false,
      projectPath: "D:/code/other",
      projectName: "Other",
    },
    {
      id: "standard",
      name: "standard",
      description: "standard",
      content: "standard",
      path: "C:/Users/ruanz/.agents/skills/standard/SKILL.md",
      source: "standard",
      readOnly: true,
    },
    {
      id: "personal",
      name: "personal",
      description: "personal",
      content: "personal",
      path: "C:/Users/ruanz/.vykor/skills/personal/SKILL.md",
      source: "personal",
      readOnly: false,
    },
    {
      id: "outside-project",
      name: "outside-project",
      description: "outside project workspace",
      content: "outside",
      path: "D:/managed/workspaces/2026-09-09/x10/.vykor/skills/outside/SKILL.md",
      source: "project",
      readOnly: false,
      projectPath: "D:/managed/workspaces/2026-09-09/x10",
      projectName: "x10",
    },
  ],
} as const

describe("DesktopSkillService", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    daemon.runtime.listSkills.mockResolvedValue(snapshot)
    daemon.skills.removeSkill.mockResolvedValue(snapshot)
    refreshedDaemon.runtime.listSkills.mockResolvedValue(snapshot)
    refreshedDaemon.skills.removeSkill.mockResolvedValue(snapshot)
  })

  it("preserves the connected daemon's marketplace route error", async () => {
    const error = new VykorApiError("Not found", 404, null)
    daemon.skills.listSkillMarketplace.mockRejectedValueOnce(error)
    const service = new DesktopSkillService()

    await expect(service.marketplace()).rejects.toBe(error)
    expect(sessionService.refreshAgentClient).not.toHaveBeenCalled()
  })

  it("preserves catalog failures reported by a daemon that supports the marketplace", async () => {
    const error = new VykorApiError("技能市场无法访问", 502, null)
    daemon.skills.listSkillMarketplace.mockRejectedValueOnce(error)

    await expect(new DesktopSkillService().marketplace()).rejects.toBe(error)
  })

  it("preserves the project and skill visibility returned by the daemon", async () => {
    daemon.runtime.listSkills.mockResolvedValueOnce(mixedSnapshot)
    const service = new DesktopSkillService()

    await expect(service.snapshot({ projectPath: "D:/code/Vykor" })).resolves.toEqual(mixedSnapshot)
    expect(daemon.runtime.listSkills).toHaveBeenCalledOnce()
    expect(daemon.runtime.listSkills).toHaveBeenCalledWith()
    expect(sessionService.refreshAgentClient).not.toHaveBeenCalled()
  })

  it("does not require the current page project to be in the skill catalog", async () => {
    daemon.runtime.listSkills.mockResolvedValueOnce(mixedSnapshot)
    const service = new DesktopSkillService()

    await expect(service.snapshot({ projectPath: "D:/code/hidden" })).resolves.toMatchObject({
      projects: mixedSnapshot.projects,
    })
  })

  it("delegates removal and returns the daemon response", async () => {
    const service = new DesktopSkillService()
    const input = {
      id: "skill_personal",
      expectedContent: "current skill contents",
      projectPath: "D:/code/Vykor",
    }

    await expect(service.remove(input)).resolves.toEqual(snapshot)
    expect(daemon.skills.removeSkill).toHaveBeenCalledWith("skill_personal", {
      expectedContent: "current skill contents",
    })
    expect(daemon.runtime.listSkills).not.toHaveBeenCalled()
  })

  it.each(["Failed to fetch", "connect ECONNREFUSED", "read ECONNRESET"])(
    "refreshes the daemon client and retries once after %s",
    async (message) => {
      daemon.runtime.listSkills.mockRejectedValueOnce(new Error(message))
      const service = new DesktopSkillService()

      await expect(service.snapshot({ projectPath: "D:/code/Vykor" })).resolves.toEqual(snapshot)
      expect(daemon.runtime.listSkills).toHaveBeenCalledOnce()
      expect(sessionService.refreshAgentClient).toHaveBeenCalledOnce()
      expect(refreshedDaemon.runtime.listSkills).toHaveBeenCalledOnce()
    }
  )

  it.each(["skill conflict", "read ECONNRESET"])("returns %s without replaying removal", async (message) => {
    const error = new Error(message)
    daemon.skills.removeSkill.mockRejectedValueOnce(error)
    const service = new DesktopSkillService()

    await expect(
      service.remove({
        id: "skill_personal",
        expectedContent: "stale contents",
        projectPath: "D:/code/Vykor",
      })
    ).rejects.toBe(error)
    expect(daemon.skills.removeSkill).toHaveBeenCalledOnce()
    expect(sessionService.refreshAgentClient).not.toHaveBeenCalled()
    expect(refreshedDaemon.skills.removeSkill).not.toHaveBeenCalled()
  })
})
