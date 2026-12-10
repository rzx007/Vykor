// @vitest-environment jsdom

import type { OrdinarySessionModels } from "@rzx/client"
import { businessDataFixture } from "@renderer/lib/__test__/business-data-fixture"
import type { DesktopProject } from "@shared/session-types"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useDesktopSessionStore } from "../store"
import { refreshedBootstrap, resetDesktopSessionStore, sidebarFixture } from "../store-test-fixtures"

const codex = { id: "codex-model", label: "Codex", provider: "codex", providerLabel: "OpenAI Codex", reasoningEfforts: ["high"] }
const other = { id: "other-model", label: "Other", provider: "other" }
const projectA = { id: "first", path: "D:/work/first", name: "First", lastOpenedAt: 1, available: true }
const projectB = { id: "second", path: "D:/work/second", name: "Second", lastOpenedAt: 2, available: true }

const store = useDesktopSessionStore.getState
const catalog = (fallback: OrdinarySessionModels["models"][number] = codex, approvalMode: OrdinarySessionModels["approvalMode"] = "full_access") => Response.json({
  model: fallback.id, provider: fallback.provider, approvalMode, models: [codex, other],
})
const access = (libraryID = "fixture-library") => Response.json({ libraryID, operations: [], outsideProject: true })

function stubStartup({
  baseUrl = "http://127.0.0.1:4310", connectionId = "fixture-connection",
  projects = [], writeAccess = () => access(), models,
}: {
  baseUrl?: string
  connectionId?: string
  projects?: DesktopProject[]
  writeAccess?: () => Response | Promise<Response>
  models: (scope: string | null) => Response | Promise<Response>
}) {
  const sessions = sidebarFixture(() => ({ ...refreshedBootstrap, projects }))
  const fixtureFetch = fetch
  vi.stubGlobal("desktop", {
    businessData: businessDataFixture,
    sessions: {
      ...sessions,
      connect: async () => ({ baseUrl, connectionId }),
      localProjectAvailability: async (paths: string[]) => paths.map(() => true),
    },
  })
  const requestModels = vi.fn(models)
  vi.stubGlobal("fetch", vi.fn(async (url: string, options?: RequestInit) => {
    const request = new URL(url)
    if (request.pathname === "/session-sidebar/write-access") return writeAccess()
    if (request.pathname === "/session-sidebar/models") return requestModels(request.searchParams.get("projectId"))
    if (request.pathname === "/projects/git") return Response.json({ git: false, branches: [] })
    return fixtureFetch(url, options)
  }))
  return requestModels
}

async function persistCatalog() {
  stubStartup({ models: () => catalog() })
  await store().initialize()
  await vi.waitFor(() => expect(store().defaultModel).toBe(codex.id))
  resetDesktopSessionStore()
}

describe("new conversation model catalog startup", () => {
  beforeEach(() => {
    localStorage.clear()
    resetDesktopSessionStore()
  })

  afterEach(() => {
    resetDesktopSessionStore()
    vi.unstubAllGlobals()
  })

  it("shows the last full list once local access is verified, then preserves the user's choice during refresh", async () => {
    await persistCatalog()
    const writeAccess = Promise.withResolvers<Response>()
    const fresh = Promise.withResolvers<Response>()
    const request = stubStartup({
      baseUrl: "http://127.0.0.1:4311", connectionId: "new-connection",
      writeAccess: () => writeAccess.promise, models: () => fresh.promise,
    })
    await store().initialize()
    await vi.waitFor(() => expect(store().loadStatus).toBe("ready"))
    expect(store().models).toEqual([])

    writeAccess.resolve(access())
    await vi.waitFor(() => expect(request).toHaveBeenCalledWith(null))
    expect(store()).toMatchObject({
      modelCatalogStatus: "ready", selectedModel: codex.id, defaultPermissionMode: "ask",
      models: [{ id: codex.id, provider: "OpenAI Codex", providerName: "codex", reasoningEfforts: ["high"] }, { id: other.id }],
    })
    await store().selectModel(store().models[0])
    fresh.resolve(catalog(other, "auto_review"))
    await vi.waitFor(() => expect(store().defaultModel).toBe(other.id))
    expect(store()).toMatchObject({ selectedModel: codex.id, selectedProvider: "codex", defaultPermissionMode: "auto_review" })
  })

  it("keeps a same-source list during a temporary error and replaces it with a successful empty list", async () => {
    await persistCatalog()
    const request = stubStartup({ models: () => new Response(null, { status: 503 }) })
    await store().refreshBootstrap()
    expect(store()).toMatchObject({ modelCatalogStatus: "ready", selectedModel: codex.id })

    request.mockImplementation(() => Response.json({ models: [] }))
    await store().refreshBootstrap()
    expect(store()).toMatchObject({ modelCatalogStatus: "ready", models: [], selectedModel: null })

    resetDesktopSessionStore()
    const fresh = Promise.withResolvers<Response>()
    const next = stubStartup({ models: () => fresh.promise })
    try {
      await store().initialize()
      await vi.waitFor(() => expect(next).toHaveBeenCalledWith(null))
      expect(store()).toMatchObject({ modelCatalogStatus: "ready", models: [] })
    } finally {
      fresh.resolve(Response.json({ models: [] }))
    }
  })

  it.each([
    { baseUrl: "http://127.0.0.1:4310", libraryID: "another-library" },
    { baseUrl: "http://localhost:4310", libraryID: "fixture-library" },
  ])("waits for a catalog from a different library or daemon host ($baseUrl, $libraryID)", async ({ baseUrl, libraryID }) => {
    await persistCatalog()
    const fresh = Promise.withResolvers<Response>()
    const request = stubStartup({ baseUrl, writeAccess: () => access(libraryID), models: () => fresh.promise })
    try {
      await store().initialize()
      await vi.waitFor(() => expect(request).toHaveBeenCalledWith(null))
      expect(store()).toMatchObject({ modelCatalogStatus: "loading", models: [], selectedModel: null })
    } finally {
      fresh.resolve(catalog(other))
    }
  })

  it("loads the newly selected project's catalog and discards the preceding project's late result", async () => {
    stubStartup({ projects: [projectA, projectB], models: () => catalog() })
    await store().initialize()
    await vi.waitFor(() => expect(store().selectedModel).toBe(codex.id))
    resetDesktopSessionStore()

    const first = Promise.withResolvers<Response>()
    const second = Promise.withResolvers<Response>()
    const request = stubStartup({ projects: [projectA, projectB], models: scope => scope === projectA.id ? first.promise : second.promise })
    try {
      await store().initialize()
      await vi.waitFor(() => expect(request).toHaveBeenCalledWith(projectA.id))
      expect(store().selectedModel).toBe(codex.id)
      await store().selectProject(projectB)
      await vi.waitFor(() => expect(request).toHaveBeenCalledWith(projectB.id))
      expect(store()).toMatchObject({ modelCatalogStatus: "loading", models: [] })
      second.resolve(catalog(other))
      await vi.waitFor(() => expect(store().defaultModel).toBe(other.id))
      first.resolve(catalog())
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(store().defaultModel).toBe(other.id)
    } finally {
      first.resolve(catalog())
      second.resolve(catalog(other))
    }
  })
})
