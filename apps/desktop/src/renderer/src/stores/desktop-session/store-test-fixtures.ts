import { businessDataFixture, resetBusinessDataFixture } from "@renderer/lib/__test__/business-data-fixture"
import type { DesktopBootstrapData, DesktopSessionView } from "@shared/session-types"
import { vi } from "vitest"
import { CURRENT_PROTOCOL_VERSION } from "@rzx/client"
import { sidebarQuery } from "./sidebar-query"

import { createInitialRuntimeState } from "./initial-state"
import { createEmptySessionRuntime } from "./operation-state"
import { createBootstrapActions } from "./bootstrap-actions"
import { createProjectDetailsCoordinator } from "./project-details-coordinator"
import { useDesktopSessionStore } from "./store"
import type { DesktopSessionRuntime } from "./types"

export type TestProject = {
  id: string
  name: string
  path: string
  lastOpenedAt: number
  available: boolean
}

export type TestProjectDetails = {
  project: TestProject
  git: boolean
  branch: string | null
  branches: string[]
}

export const refreshedBootstrap: DesktopBootstrapData = {
  connected: true,
  projects: [],
  sessions: [],
  archivedSessions: [],
  models: [
    {
      id: "deepseek-chat",
      label: "DeepSeek Chat",
      provider: "DeepSeek",
      providerName: "deepseek",
    },
  ],
  defaultModel: "deepseek-chat",
  defaultProvider: "deepseek",
  defaultPermissionMode: "ask",
  attachments: {
    daemonSupported: false,
    interactionEnabled: false,
    uploadModes: [],
    limits: null,
  },
  outsideProjectWorkspaceRoot: "C:\\Users\\tester\\Documents\\Vykor",
}

export function sidebarFixture(
  data: () => DesktopBootstrapData = () => refreshedBootstrap,
  state?: (sessionId: string) => DesktopSessionView,
) {
  const baseUrl = "http://127.0.0.1:4310"
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const path = new URL(url).pathname
    switch (path) {
      case "/capabilities": return Response.json({ serverVersion: "fixture",
        protocol: { version: CURRENT_PROTOCOL_VERSION }, features: { scopedSessionReads: state ? 2 : 1 } })
      case "/sessions": return Response.json({ sessions: [...data().sessions, ...data().archivedSessions] })
      case "/session-sidebar/projects": return Response.json({ projects: data().projects })
      case "/session-sidebar/library": return Response.json({ id: "fixture-library" })
      case "/events/stream": return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode(": connected\n\n"))
      } }))
      default: {
        const match = /^\/sessions\/([^/]+)\/state$/.exec(path)
        if (state && match) return Response.json({ ...state(decodeURIComponent(match[1])), attempts: [] })
        throw new Error("Unexpected sidebar request")
      }
    }
  }))
  return {
    hostInfo: vi.fn(async () => ({
      documentsDir: "C:\\Users\\tester\\Documents", managedWorkspaceRoots: [],
      outsideProjectWorkspaceRoot: data().outsideProjectWorkspaceRoot,
    })),
    readAccess: vi.fn(async () => ({ baseUrl, token: ("vks1_" + "a".repeat(64)), expiresAt: Date.now() + 60_000 })),
    daemonStatus: vi.fn(async () => ({ phase: "ready", message: "ready", updatedAt: 1, url: baseUrl })),
    onUpdated: () => () => {},
    onDaemonStatusChanged: () => () => {},
    onDaemonRestarted: () => () => {},
    onDataDirectoryChanged: () => () => {},
  }
}

const initialState = useDesktopSessionStore.getState()

export function resetDesktopSessionStore(): void {
  sidebarQuery.disconnect("fixture reset")
  resetBusinessDataFixture()
  if (typeof window !== "undefined" && window.document) Object.defineProperty(window, "desktop", { configurable: true, writable: true, value: { ...window.desktop, businessData: businessDataFixture } })
  else vi.stubGlobal("window", { desktop: { businessData: businessDataFixture } })
  if (typeof localStorage === "undefined") {
    const values = new Map<string, string>()
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value) },
      removeItem: (key: string) => { values.delete(key) },
      clear: () => values.clear(),
    })
  }
  useDesktopSessionStore.setState({
    ...initialState,
    ...createInitialRuntimeState(),
    ...createBootstrapActions({
      get: useDesktopSessionStore.getState,
      set: useDesktopSessionStore.setState,
      projectDetailsCoordinator: createProjectDetailsCoordinator(),
    }),
  }, true)
}

export function sessionRuntime(sessionId: string): DesktopSessionRuntime {
  return useDesktopSessionStore.getState().sessionRuntimes[sessionId] ?? createEmptySessionRuntime()
}

export function emptySessionView(sessionId: string, cursor = 0): DesktopSessionView {
  return {
    cursor,
    syncStatus: "connected",
    session: {
      id: sessionId,
      cwd: "D:\\repo",
      title: "test",
      model: "test-model",
      status: "idle",
      metadata: {},
      createdAt: 1,
      updatedAt: 1,
    },
    inputs: [],
    messages: [],
    parts: [],
    runs: [],
    tasks: [],
    permissions: [],
  }
}

export function projectDetails(
  project: TestProject,
  branch: string | null = null
): TestProjectDetails {
  return {
    project,
    git: Boolean(branch),
    branch,
    branches: branch ? [branch] : [],
  }
}
