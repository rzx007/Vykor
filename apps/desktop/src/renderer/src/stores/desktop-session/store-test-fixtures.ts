import {
  businessDataFixture,
  resetBusinessDataFixture,
} from "@renderer/lib/__test__/business-data-fixture"
import type { DesktopBootstrapData, DesktopSessionView } from "@shared/session-types"
import { onTestFinished, vi } from "vitest"
import { CURRENT_PROTOCOL_VERSION } from "@rzx/client"
import { sidebarQuery } from "./sidebar-query"

import { createInitialRuntimeState } from "./initial-state"
import { createEmptySessionRuntime } from "./operation-state"
import { createBootstrapActions } from "./bootstrap-actions"
import { createProjectDetailsCoordinator } from "./project-details-coordinator"
import { attachDesktopSessionEvents, useDesktopSessionStore } from "./store"
import type { DesktopSessionRuntime, PromptActions } from "./types"
import type {
  CreateDesktopSessionInput,
  DesktopSessionRecord,
  SendDesktopPromptInput,
} from "@shared/session-types"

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

type ProjectReplies = {
  inspect?: (input: { path: string }) => Promise<TestProjectDetails>
  checkoutBranch?: (input: { path: string; branch: string }) => Promise<TestProjectDetails>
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
  state?: (sessionId: string) => DesktopSessionView
) {
  const baseUrl = "http://127.0.0.1:4310"
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const path = new URL(url).pathname
      switch (path) {
        case "/capabilities":
          return Response.json({
            serverVersion: "fixture",
            protocol: { version: CURRENT_PROTOCOL_VERSION },
            features: {
              scopedSessionReads: state ? 2 : 1,
              ordinarySessionPrompt: 1,
              ordinarySessionCreate: 1,
            },
          })
        case "/session-sidebar/write-access":
          return Response.json({
            libraryID: "fixture-library",
            clientID: "fixture-client",
            operations: [],
            outsideProject: true,
          })
        case "/session-sidebar/models": {
          const runtime = data()
          return Response.json({
            model: runtime.defaultModel,
            provider: runtime.defaultProvider,
            approvalMode: runtime.defaultPermissionMode,
            models: runtime.models.map(({ provider, providerName, ...model }) => ({
              ...model,
              provider: providerName,
              providerLabel: provider,
            })),
          })
        }
        case "/sessions":
          return Response.json({ sessions: [...data().sessions, ...data().archivedSessions] })
        case "/session-sidebar/projects":
          return Response.json({ projects: data().projects })
        case "/session-sidebar/library":
          return Response.json({ id: "fixture-library" })
        case "/events/stream":
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(": connected\n\n"))
              },
            })
          )
        default: {
          const match = /^\/sessions\/([^/]+)\/state$/.exec(path)
          if (state && match)
            return Response.json({ ...state(decodeURIComponent(match[1])), attempts: [] })
          throw new Error("Unexpected sidebar request")
        }
      }
    })
  )
  return {
    hostInfo: vi.fn(async () => ({
      documentsDir: "C:\\Users\\tester\\Documents",
      managedWorkspaceRoots: [],
      outsideProjectWorkspaceRoot: data().outsideProjectWorkspaceRoot,
    })),
    connect: vi.fn(async () => ({
      baseUrl,
      connectionId: "fixture-connection",
    })),
    daemonStatus: vi.fn(async () => ({
      phase: "ready",
      message: "ready",
      updatedAt: 1,
      url: baseUrl,
    })),
    onUpdated: () => () => {},
    onDaemonStatusChanged: () => () => {},
    onConnectionClosed: () => () => {},
    onDataDirectoryChanged: () => () => {},
  }
}

/** Route test replies through the scoped connection used by the store. */
export function stubSessionOperationWindow(
  windowValue: {
    desktop: { sessions?: object; [key: string]: unknown }
    [key: string]: unknown
  },
  projects?: ProjectReplies
): void {
  const desktop = { businessData: businessDataFixture, ...windowValue.desktop }
  if (typeof window !== "undefined" && window.document) vi.stubGlobal("desktop", desktop)
  else vi.stubGlobal("window", { ...windowValue, desktop })
  type Bridge = Record<string, ((input?: Record<string, unknown>) => unknown) | undefined>
  const bridge = windowValue.desktop.sessions as Bridge | undefined
  if (
    !bridge ||
    ![
      "openTemporary",
      "fork",
      "rename",
      "setPinned",
      "archive",
      "delete",
      "updateModel",
      "updatePermissionMode",
      "updateEffort",
      "updatePluginSelection",
      "getContextUsage",
      "interrupt",
      "replyPermission",
      "editLatestPrompt",
      "promoteQueuedPrompt",
      "cancelQueuedPrompt",
    ].some((name) => typeof bridge[name] === "function")
  )
    return
  if (bridge.create || projects) connectSessionCreationFixture(projects)
  const connection =
    sidebarQuery.connection ??
    sidebarQuery.connect({ baseUrl: "http://127.0.0.1:4310", token: "vks1_" + "a".repeat(64) })
  Object.defineProperty(connection, "libraryID", { value: "fixture-library", configurable: true })
  const call = (
    method: string,
    input: { sessionID: string; libraryID?: string } & Record<string, unknown>
  ) => {
    const { sessionID, libraryID: _, ...body } = input
    return bridge[method]?.({ sessionId: sessionID, ...body })
  }
  Object.assign(connection, {
    ...(!bridge.create
      ? {
          prepare: async <T extends object>(input: T) => {
            const {
              libraryID: _,
              clientID: __,
              ...business
            } = input as T & { libraryID?: string; clientID?: string }
            return { ...business, recovery: "fixture-scope" }
          },
        }
      : {}),
    ...(bridge.openTemporary
      ? {
          observe: async function* (sessionId: string, signal: AbortSignal) {
            const read = bridge.openTemporary as unknown as (
              id: string
            ) => Promise<DesktopSessionView>
            const view = await read(sessionId)
            signal.throwIfAborted()
            yield { ...view, status: "connected" as const, libraryID: "fixture-library" }
            if (!signal.aborted)
              await new Promise<void>((resolve) =>
                signal.addEventListener("abort", () => resolve(), { once: true })
              )
          },
        }
      : {}),
    async configure(input) {
      const method =
        input.model !== undefined
          ? "updateModel"
          : input.effort !== undefined
            ? "updateEffort"
            : input.permissionMode !== undefined || input.workMode !== undefined
              ? "updatePermissionMode"
              : "updatePluginSelection"
      return (await call(
        method,
        Object.fromEntries(
          Object.entries(input).filter(([, value]) => value !== undefined)
        ) as typeof input
      )) as DesktopSessionRecord
    },
    async fork({ forkID: _, ...input }) {
      return (await call("fork", input)) as DesktopSessionRecord
    },
    async rename(input) {
      return (await call("rename", input)) as DesktopSessionRecord
    },
    async pin(input) {
      return (await call("setPinned", input)) as DesktopSessionRecord
    },
    async archive(input) {
      return (await (
        bridge.archive as ((id: string) => Promise<DesktopSessionRecord>) | undefined
      )?.(input.sessionID)) as DesktopSessionRecord
    },
    async delete(input) {
      return (await (bridge.delete as ((id: string) => Promise<string[]>) | undefined)?.(
        input.sessionID
      )) as string[]
    },
    async contextUsage({ sessionID, projectId: _, ...query }) {
      const state = useDesktopSessionStore.getState()
      const cwd =
        state.sessionView?.session.cwd ??
        state.selectedProject?.path ??
        state.outsideProjectWorkspaceRoot
      return {
        snapshot: await bridge.getContextUsage?.({
          cwd,
          ...(sessionID ? { sessionId: sessionID } : {}),
          ...query,
        }),
      }
    },
    async interrupt(input) {
      await call("interrupt", input)
      return { queuedRunIds: [], interrupted: true }
    },
    async replyPermission({ sessionID: _, recovery: __, runID: ___, requestID, ...input }) {
      await bridge.replyPermission?.({ permissionId: requestID, ...input })
      return {} as Awaited<ReturnType<typeof connection.replyPermission>>
    },
    async editLatestPrompt(input) {
      await call("editLatestPrompt", input)
      return {} as Awaited<ReturnType<typeof connection.editLatestPrompt>>
    },
    async promoteQueuedPrompt({ inputID, ...input }) {
      await call("promoteQueuedPrompt", { ...input, inputId: inputID })
      return {} as Awaited<ReturnType<typeof connection.promoteQueuedPrompt>>
    },
    async cancelQueuedPrompt({ inputID, ...input }) {
      await call("cancelQueuedPrompt", { ...input, inputId: inputID })
      return {} as Awaited<ReturnType<typeof connection.cancelQueuedPrompt>>
    },
  } satisfies Partial<typeof connection>)
}

/** Reuse existing controlled session replies while sending through the renderer's scoped SDK. */
export function connectSessionCreationFixture(projects?: ProjectReplies): void {
  if (sidebarQuery.connection) return
  const desktop = window.desktop.sessions as typeof window.desktop.sessions & {
    create?: (input: CreateDesktopSessionInput) => Promise<DesktopSessionRecord>
    openTemporary?: (id: string) => Promise<DesktopSessionView>
    editLatestPrompt?: (
      input: import("@shared/session-types").EditLatestDesktopPromptInput
    ) => Promise<void>
  }
  const descriptor = { baseUrl: "http://127.0.0.1:4310", connectionId: "fixture-connection" }
  const send = desktop.sendPrompt
  const snapshot = desktop.openTemporary
  desktop.connect = async () => descriptor
  desktop.onDaemonStatusChanged ??= () => () => {}
  desktop.onDataDirectoryChanged ??= () => () => {}
  desktop.onConnectionClosed ??= () => () => {}
  const applied = new Set<string>()
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname
      if (path === "/capabilities")
        return Response.json({
          serverVersion: "fixture",
          protocol: { version: CURRENT_PROTOCOL_VERSION },
          features: {
            scopedSessionReads: 2,
            ordinarySessionPrompt: 2,
            ordinarySessionCreate: 2,
            ordinarySessionOperations: 1,
          },
        })
      if (path === "/session-sidebar/library") return Response.json({ id: "fixture-library" })
      if (path === "/session-sidebar/write-access")
        return Response.json({
          libraryID: "fixture-library",
          clientID: "fixture-client",
          outsideProject: true,
          operations: ["create", "create.reconcile", "prompt", "prompt.reconcile", "prompt.edit"],
        })
      if (path === "/events/stream")
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(": connected\n\n"))
            },
          })
        )
      const body = init?.body && JSON.parse(String(init.body))
      if (path === "/projects/inspect" && init?.method === "POST" && projects?.inspect)
        return Response.json(await projects.inspect(body))
      if (path === "/projects/branches/checkout" && init?.method === "POST" && projects?.checkoutBranch)
        return Response.json(await projects.checkoutBranch(body))
      const state = /^\/sessions\/([^/]+)\/state$/.exec(path)
      if (state) {
        const id = decodeURIComponent(state[1]!)
        try {
          const view = await (snapshot?.(id) ?? emptySessionView(id))
          return Response.json({ ...view, attempts: [] })
        } catch (error) {
          return Response.json({ error: (error as Error).message }, { status: 503 })
        }
      }
      const edit = /^\/sessions\/([^/]+)\/prompts\/latest\/edit$/.exec(path)
      if (edit) {
        const { libraryID: _library, ...request } = body
        await desktop.editLatestPrompt?.({
          ...request,
          sessionId: decodeURIComponent(edit[1]!),
          attachments: request.attachments ?? [],
        })
        return Response.json({}, { status: 202 })
      }
      if (path === "/sessions" && init?.method === "POST" && desktop.create) {
        const { id: _id, libraryID: _library, location, ...request } = body
        if (request.projectId) {
          request.cwd = useDesktopSessionStore.getState().selectedProject?.path
          if (location === "worktree") request.taskLocation = location
        }
        try {
          return Response.json(
            { status: "created", session: await desktop.create(request) },
            { status: 201 }
          )
        } catch (error) {
          return Response.json({ error: String(error) }, { status: 409 })
        }
      }
      const prompt = /^\/sessions\/([^/]+)\/prompts(?:\/([^/]+)\/reconcile)?$/.exec(path)
      if (prompt) {
        const sessionId = decodeURIComponent(prompt[1]!)
        const receipt = { status: "admitted", sessionID: sessionId, inputID: body.id }
        if (prompt[2])
          return Response.json(applied.has(body.id) ? receipt : { status: "not_admitted" })
        const { libraryID: _library, attachmentDraftIDs: _drafts, ...request } = body
        try {
          await send?.({
            ...request,
            sessionId,
            attachments: request.attachments ?? [],
          } as SendDesktopPromptInput)
          applied.add(body.id)
        } catch (error) {
          return Response.json({ error: String(error) }, { status: 409 })
        }
        return Response.json(receipt, { status: 202 })
      }
      return Response.json({ error: "Unexpected session fixture request" }, { status: 404 })
    })
  )
  sidebarQuery.connect(descriptor)
  const detach = attachDesktopSessionEvents()
  onTestFinished(() => {
    detach()
    sidebarQuery.disconnect("fixture finished")
  })
}

/** Keep controlled replies at the SDK boundary; the native send IPC is absent in this fixture. */
export function stubOrdinaryPromptWindow(
  windowValue: Parameters<typeof stubSessionOperationWindow>[0]
): void {
  const sessions = windowValue.desktop.sessions as
    | (Partial<Window["desktop"]["sessions"]> & {
        openTemporary?: (id: string) => Promise<DesktopSessionView>
        checkPromptAccepted?: (input: { sessionId: string; inputId: string }) => Promise<boolean>
      })
    | undefined
  const { sendPrompt, checkPromptAccepted, openTemporary, ...native } = sessions ?? {}
  stubSessionOperationWindow({
    ...windowValue,
    desktop: { ...windowValue.desktop, sessions: native },
  })
  if (sessions && "create" in sessions && typeof sessions.create === "function")
    connectSessionCreationFixture()
  const connection =
    sidebarQuery.connection ??
    sidebarQuery.connect({ baseUrl: "http://127.0.0.1:4310", token: "vks1_" + "a".repeat(64) })
  Object.defineProperty(connection, "libraryID", { value: "fixture-library", configurable: true })
  const admitted = new Set<string>()
  Object.assign(connection, {
    ...(!(sessions && "create" in sessions && typeof sessions.create === "function")
      ? {
          prepare: async <T extends object>(input: T) => {
            const {
              libraryID: _,
              clientID: __,
              ...business
            } = input as T & { libraryID?: string; clientID?: string }
            return { ...business, recovery: "fixture-scope" }
          },
        }
      : {}),
    writeAccess: async () => ({
      libraryID: "fixture-library",
      clientID: "fixture-client",
      outsideProject: true,
      operations: ["create", "create.reconcile", "prompt", "prompt.reconcile", "prompt.edit"],
    }),
    async prompt({
      sessionID,
      inputID,
      items,
      attachments = [],
      delivery,
      expectedActiveRunId,
      interactiveUiEnabled,
      appContextIDs,
    }) {
      if (!inputID) throw new Error("The fixture requires the original input ID")
      await sendPrompt?.({
        sessionId: sessionID,
        id: inputID,
        items: items ?? [],
        attachments: attachments.map((item) => ({
          ...item,
          intent: item.intent ?? "auto",
          displayName: item.displayName ?? "",
        })),
        ...(delivery === undefined ? {} : { delivery }),
        ...(expectedActiveRunId === undefined ? {} : { expectedActiveRunId }),
        ...(interactiveUiEnabled === undefined ? {} : { interactiveUiEnabled }),
        ...(appContextIDs?.length ? { pluginAppContextIds: appContextIDs } : {}),
      })
      admitted.add(inputID)
      return { status: "admitted", sessionID, inputID }
    },
    async hasPromptInput({ sessionID, inputID }) {
      return checkPromptAccepted
        ? await checkPromptAccepted({ sessionId: sessionID, inputId: inputID })
        : admitted.has(inputID)
    },
    async reconcilePrompt({ sessionID, inputID }) {
      if (!inputID) throw new Error("The fixture requires the original input ID")
      const accepted = checkPromptAccepted
        ? await checkPromptAccepted({ sessionId: sessionID, inputId: inputID })
        : admitted.has(inputID)
      return accepted ? { status: "admitted", sessionID, inputID } : { status: "not_admitted" }
    },
    async *observe(sessionID, signal) {
      const current = useDesktopSessionStore.getState().sessionView
      const view = openTemporary
        ? await openTemporary(sessionID)
        : current?.session.id === sessionID
          ? current
          : ordinarySessionView(sessionID)
      yield { ...view, libraryID: "fixture-library", status: "connected" as const }
      if (!signal.aborted)
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true })
        )
    },
  } satisfies Partial<typeof connection>)
  window.desktop.pluginApps ??= {
    preparePromptContexts: vi.fn(async () => "fixture-app-capture"),
  } as typeof window.desktop.pluginApps
}

export function ordinarySessionView(sessionID: string, cursor = 0): DesktopSessionView {
  return { ...emptySessionView(sessionID, cursor), libraryID: "fixture-library" }
}

export function ordinaryFixtureReadAccess(sessionID: string) {
  const connection = sidebarQuery.connection
  if (!connection) throw new Error("Ordinary SDK fixture is not connected")
  return { sessionID, libraryID: "fixture-library", connection, signal: connection.signal }
}

/** Prepare the read selection each old intent test assumes before invoking the production action. */
export function sendOrdinaryFixtureMessage(
  ...[content, options]: Parameters<PromptActions["sendMessage"]>
): Promise<void> {
  const state = useDesktopSessionStore.getState()
  const sessionID = options?.target?.sessionId ?? state.activeSessionId
  const connection = sidebarQuery.connection
  if (!sessionID || !connection) return state.sendMessage(content, options)
  const view = options?.target
    ? (options.target.view ?? ordinarySessionView(sessionID))
    : state.sessionView?.session.id === sessionID
      ? state.sessionView
      : ordinarySessionView(sessionID)
  view.libraryID = "fixture-library"
  const access = ordinaryFixtureReadAccess(sessionID)
  if (!options?.target)
    useDesktopSessionStore.setState({ sessionView: view, sessionReadAccess: access })
  return state.sendMessage(
    content,
    options?.target ? { ...options, target: { ...options.target, view, access } } : options
  )
}

const initialState = useDesktopSessionStore.getState()

export function resetDesktopSessionStore(): void {
  useDesktopSessionStore.setState({
    activeSessionId: null,
    sessionView: null,
    sessionReadAccess: undefined,
  })
  sidebarQuery.disconnect("fixture reset")
  resetBusinessDataFixture()
  if (typeof window !== "undefined" && window.document)
    Object.defineProperty(window, "desktop", {
      configurable: true,
      writable: true,
      value: { ...window.desktop, businessData: businessDataFixture },
    })
  else vi.stubGlobal("window", { desktop: { businessData: businessDataFixture } })
  if (typeof localStorage === "undefined") {
    const values = new Map<string, string>()
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value)
      },
      removeItem: (key: string) => {
        values.delete(key)
      },
      clear: () => values.clear(),
    })
  }
  useDesktopSessionStore.setState(
    {
      ...initialState,
      ...createInitialRuntimeState(),
      ...createBootstrapActions({
        get: useDesktopSessionStore.getState,
        set: useDesktopSessionStore.setState,
        projectDetailsCoordinator: createProjectDetailsCoordinator(),
      }),
    },
    true
  )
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
