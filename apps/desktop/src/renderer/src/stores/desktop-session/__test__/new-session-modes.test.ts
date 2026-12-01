import { connectSessionCreationFixture } from "../store-test-fixtures"
import { businessDataFixture } from "@renderer/lib/__test__/business-data-fixture"
import type { CreateDesktopSessionInput } from "@shared/session-types"
import { afterEach, expect, it, vi } from "vitest"
import { useDesktopSessionStore } from "../store"
import { emptySessionView, resetDesktopSessionStore } from "../store-test-fixtures"

afterEach(() => {
  vi.unstubAllGlobals()
})

it.each([false, true])("passes only chosen modes when starting a project conversation (explicit=%s)", async (explicit) => {
  resetDesktopSessionStore()
  const view = emptySessionView("new-session")
  const project = { id: "project", path: view.session.cwd, name: "repo", available: true, lastOpenedAt: 0 }
  view.session.projectId = project.id
  const create = vi.fn(async (input: CreateDesktopSessionInput) => {
    view.session.metadata = { runtime: {
      approvalMode: input.permissionMode ?? "auto_review",
      workMode: input.workMode ?? "plan",
    } }
    return view.session
  })
  vi.stubGlobal("window", { desktop: { businessData: businessDataFixture, sessions: {
    create,
    openTemporary: vi.fn(async () => view),
    sendPrompt: vi.fn(async () => undefined),
    setDefaultPermissionMode: vi.fn(async () => undefined),
  } } })
  useDesktopSessionStore.setState({
    workspaceMode: "project", projects: [project], selectedProject: project,
    defaultModel: "fixture", defaultPermissionMode: "ask", selectedPermissionMode: "ask",
  })
  if (explicit) {
    await useDesktopSessionStore.getState().selectPermissionMode("ask")
    useDesktopSessionStore.getState().selectWorkMode("execute")
  }
  connectSessionCreationFixture()
  await useDesktopSessionStore.getState().startSession("first prompt")

  expect(create).toHaveBeenCalledWith({
    cwd: project.path, projectId: project.id, model: "fixture",
    ...(explicit ? { permissionMode: "ask", workMode: "execute" } : {}),
  })
  expect(useDesktopSessionStore.getState()).toMatchObject({
    selectedPermissionMode: explicit ? "ask" : "auto_review",
    selectedWorkMode: explicit ? "execute" : "plan",
  })
})
