import { normalizeApprovalMode, VykorApiError } from "@rzx/client"
import { isRetryableSessionConnectionError, type DesktopBootstrapData, type DesktopPermissionMode } from "@shared/session-types"
import { z } from "zod"

import { sessionProvider } from "./helpers"
import type { SidebarConnection } from "./sidebar-query"
import type { DesktopStoreContext } from "./types"

const cacheKey = "vykor.desktop.model-catalog.v1"
const catalogSchema = z.object({
  model: z.string().nullish(),
  provider: z.string().nullish(),
  models: z.array(z.object({
    id: z.string(), label: z.string(), provider: z.string(), providerLabel: z.string().optional(),
    hint: z.string().optional(), contextWindow: z.number().optional(), outputLimit: z.number().optional(),
    reasoning: z.boolean().optional(), reasoningEfforts: z.array(z.string()).optional(),
    vision: z.boolean().optional(), inputModalities: z.array(z.string()).optional(),
    inputCapabilities: z.object({ image: z.enum(["native", "unsupported", "unknown"]) }).optional(),
    toolCalling: z.boolean().optional(), status: z.enum(["active", "beta"]).optional(),
  })),
})
const liveCatalogSchema = catalogSchema.extend({ approvalMode: z.string().nullish() })
const cacheSchema = z.object({ scope: z.string(), catalog: catalogSchema })
type ModelCatalog = z.infer<typeof catalogSchema>
type ModelAccess = Awaited<ReturnType<SidebarConnection["writeAccess"]>>

function readCache(scope: string): ModelCatalog | undefined {
  try {
    const raw = localStorage.getItem(cacheKey)
    if (!raw) return undefined
    const entry = cacheSchema.safeParse(JSON.parse(raw))
    if (entry.success && entry.data.scope === scope) return entry.data.catalog
  } catch {
    // Cached lists are optional when storage is unavailable or damaged.
  }
  return undefined
}

function saveCache(scope: string, catalog: ModelCatalog): void {
  try {
    localStorage.setItem(cacheKey, JSON.stringify({ scope, catalog }))
  } catch {
    // The live list still works when storage is unavailable.
  }
}

export function createModelCatalog({ get, set }: DesktopStoreContext) {
  let source: { connection: SidebarConnection; access: ModelAccess; outsideRoot: string } | undefined
  let request: { connection: SidebarConnection; scope: string; abort: AbortController; result: Promise<void> } | undefined
  let displayedScope: string | undefined

  const clear = (modelCatalogStatus: "idle" | "loading" | "error") => {
    displayedScope = undefined
    set(state => ({
      modelCatalogStatus, models: [], defaultModel: null, defaultProvider: null, defaultPermissionMode: "ask",
      ...(!state.activeSessionId && {
        selectedModel: null, selectedProvider: null,
        selectedPermissionMode: state.newSessionModes.permissionMode ?? "ask",
      }),
    }))
  }

  const publish = (scope: string, catalog: ModelCatalog, defaultPermissionMode: DesktopPermissionMode) => {
    displayedScope = scope
    const models = catalog.models.map(({ provider, providerLabel, ...model }) => ({
      ...model, provider: providerLabel ?? provider, providerName: provider,
    }))
    const defaultModel = catalog.model ?? null
    const defaultProvider = catalog.provider ?? null
    set(state => {
      const explicit = state.newSessionModelSelection
      const preferred = explicit && models.some(item =>
        item.id === explicit.model && item.providerName === explicit.provider) ? explicit : undefined
      const recent = preferred ?? mostRecentSessionSelection({ models, sessions: state.sessions })
      return {
        modelCatalogStatus: "ready", models, defaultModel, defaultProvider, defaultPermissionMode,
        ...(!state.activeSessionId && {
          selectedModel: recent.model ?? defaultModel,
          selectedProvider: recent.provider ?? defaultProvider,
          selectedPermissionMode: state.newSessionModes.permissionMode ?? defaultPermissionMode,
        }),
      }
    })
  }

  const refresh = (force = false): Promise<void> => {
    if (!source || source.connection.signal.aborted) return Promise.resolve()
    const { connection, access, outsideRoot } = source
    const { loadStatus, workspaceMode, selectedProject, projects, sidebarScope } = get()
    if (loadStatus !== "ready" || !sidebarScope) return Promise.resolve()
    const granted = projects.filter(project => sidebarScope.projects.has(project.id))
    const project = workspaceMode === "project" && !selectedProject?.localOnly
      ? granted.find(item => item.id === selectedProject?.id) : undefined
    const fallback = project ?? (!access.outsideProject ? granted[0] : undefined)
    const address = new URL(connection.baseUrl)
    // A registered local daemon can receive a new port when it restarts. Write access verifies its library.
    if (connection.readAccessId && ["127.0.0.1", "localhost", "[::1]"].includes(address.hostname)) address.port = ""
    const workspace = fallback ? [fallback.id, fallback.path] : access.outsideProject === true
    const scope = JSON.stringify([address.href, access.libraryID ?? null, outsideRoot, workspace])
    const canCache = Boolean(connection.readAccessId && access.libraryID && (fallback || access.outsideProject === true))
    if (!force && request?.connection === connection && request.scope === scope) return request.result

    request?.abort.abort()
    const abort = new AbortController()
    const isCurrent = () => !abort.signal.aborted && !connection.signal.aborted
    const result = Promise.resolve().then(async () => {
      if (!isCurrent()) return
      try {
        const { approvalMode, ...catalog } = liveCatalogSchema.parse(await connection.models(
          fallback ? { projectId: fallback.id } : {}, { signal: abort.signal },
        ))
        if (!isCurrent()) return
        if (canCache) saveCache(scope, catalog)
        publish(scope, catalog, normalizeApprovalMode(approvalMode) ?? "ask")
      } catch (error) {
        if (!isCurrent()) return
        if (error instanceof VykorApiError && !isRetryableSessionConnectionError(error)) {
          try {
            if (canCache && readCache(scope)) localStorage.removeItem(cacheKey)
          } catch { /* Storage may be unavailable. */ }
        } else if (displayedScope === scope) return
        clear("error")
      }
    })
    request = { connection, scope, abort, result }
    if (displayedScope !== scope) {
      const cached = canCache ? readCache(scope) : undefined
      if (cached) publish(scope, cached, "ask")
      else clear("loading")
    }
    return result
  }

  return {
    refresh,
    useVerifiedAccess(connection: SidebarConnection, access: ModelAccess, outsideRoot: string) {
      source = { connection, access, outsideRoot }
      return refresh(true)
    },
    reset(status: "idle" | "loading" | "error") {
      request?.abort.abort()
      request = undefined
      source = undefined
      clear(status)
    },
  }
}

export function mostRecentSessionSelection(data: Pick<DesktopBootstrapData, "sessions" | "models">): {
  model: string | null
  provider: string | null
} {
  const latest = data.sessions.reduce<DesktopBootstrapData["sessions"][number] | null>(
    (current, candidate) =>
      !current || candidate.updatedAt > current.updatedAt ? candidate : current,
    null
  )
  if (!latest) return { model: null, provider: null }
  const provider = sessionProvider(latest, null)
  if (!data.models.some((item) => item.id === latest.model && item.providerName === provider)) {
    return { model: null, provider: null }
  }
  return { model: latest.model, provider }
}
