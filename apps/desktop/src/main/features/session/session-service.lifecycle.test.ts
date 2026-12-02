import { EventEmitter } from "node:events"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { randomUUID } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  CURRENT_PROTOCOL_VERSION,
  HttpTransport,
  VykorClient,
  type SessionStateSnapshot,
} from "@rzx/client"
import { startVykorDaemon } from "@vykor/server/daemon-host"
const send = vi.hoisted(() => vi.fn())
const showOpenDialog = vi.hoisted(() => vi.fn())
vi.mock("electron", () => ({
  app: { getPath: () => "D:/test", getVersion: () => "1" },
  BrowserWindow: {
    fromWebContents: () => null,
    getAllWindows: () => [{ webContents: { isDestroyed: () => false, send } }],
  },
  dialog: { showOpenDialog },
  clipboard: {},
  shell: {},
}))
vi.mock("../browser/browser-agent-service", () => ({ browserAgentService: {} }))
import { DesktopSessionService, desktopSessionService } from "./session-service"
import { DaemonConnectionService } from "./daemon-connection-service"
import { ComputerPromptNotSubmittedError } from "../computer/computer-bridge"
import { workspaceService } from "../workspace/workspace-service"
beforeEach(() => vi.clearAllMocks())

it("saves the default model once and bootstraps the same daemon client", async () => {
  const { service, connection } = serviceWithConnection()
  const input = {
    model: "model-1",
    provider: "gateway",
    effort: null,
    expectedRevision: "read-revision",
  }
  const model = { id: input.model, label: "Model", providerName: input.provider, provider: "Gateway" }
  const capabilities = {
    serverVersion: "test",
    protocol: { version: CURRENT_PROTOCOL_VERSION },
    features: {},
  }
  const listModels = vi.fn(() => ({ providers: [{ name: input.provider, models: [model] }] }))
  const write = vi.fn()
  const client = new VykorClient({
    baseUrl: "http://daemon.test",
    token: "fixture-token",
    fetch: async (url, init) => {
      const request = new Request(url, init)
      const { pathname } = new URL(request.url)
      if (pathname === "/capabilities") return Response.json(capabilities)
      expect(request.headers.get("authorization")).toBe("Bearer fixture-token")
      if (pathname === "/runtime/defaults") return Response.json({
        model: input.model, provider: input.provider, modelDisabled: false, approvalMode: "ask",
      })
      if (pathname === "/models") return Response.json(listModels())
      expect(request.method).toBe("PATCH")
      expect(pathname).toBe("/providers/default-model")
      write(await request.json())
      return Response.json({
        models: [model],
        provider: input.provider,
        model: input.model,
        effort: null,
        disabled: false,
        revision: "saved-revision",
      })
    },
  })
  const getClient = vi.spyOn(connection, "getClient").mockResolvedValue(client)
  const getTransport = vi.spyOn(connection, "getTransport")

  await expect(service.setDefaultModel(input)).resolves.toMatchObject({
    defaultModel: input.model,
    defaultProvider: input.provider,
    models: [model],
  })
  expect(write).toHaveBeenCalledExactlyOnceWith(input)
  expect(getClient).toHaveBeenCalledOnce()
  expect(getTransport).not.toHaveBeenCalled()
  expect(listModels).toHaveBeenCalledOnce()
})

it("revokes the exact Computer run synchronously before Chat Stop connects to the daemon", async () => {
  const { service, connection } = serviceWithConnection()
  const revoke = vi.spyOn(connection, "revokeComputerRun")
  const connect = vi.spyOn(service, "agentClient").mockRejectedValue(new Error("daemon offline"))
  const pending = service.interruptSession({ sessionId: "session", expectedRunId: "run" })
  expect(revoke).toHaveBeenCalledExactlyOnceWith("session", "run")
  expect(revoke.mock.invocationCallOrder[0]).toBeLessThan(connect.mock.invocationCallOrder[0]!)
  await expect(pending).rejects.toThrow(/daemon offline/)
})

it("does not submit a preparing Computer prompt after an untargeted Chat Stop", async () => {
  const { service, connection } = serviceWithConnection()
  const owner = await bindComputerSession(service)
  vi.spyOn(service, "agentClient").mockRejectedValue(new Error("daemon offline"))
  let finishPreparation!: () => void
  const preparing = new Promise<void>(resolve => { finishPreparation = resolve })
  const submit = vi.fn()
  vi.spyOn(connection, "getComputerBridge").mockImplementation(async authorize => {
    await preparing
    authorize()
    return { submit } as never
  })
  const request = service.sendComputerPrompt(owner, {
    id: "input", sessionId: "session", items: [{ type: "text", text: "打开记事本" }], attachments: [],
  }, () => {}, new AbortController().signal)
  await expect(service.interruptSession({ sessionId: "session" })).rejects.toThrow(/daemon offline/)
  const rejected = expect(request).rejects.toThrow(/电脑操作已停止/)
  finishPreparation()
  await rejected
  expect(submit).not.toHaveBeenCalled()
})

it("finishes an automatic message receipt after switching chats while revoking its Computer view", async () => {
  const { service, connection } = serviceWithConnection()
  const owner = await bindComputerSession(service)
  const pending = Promise.withResolvers<void>()
  const submit = vi.fn(() => pending.promise)
  vi.spyOn(connection, "getComputerBridge").mockResolvedValue({ submit } as never)
  const invalidated = vi.spyOn(connection, "invalidateComputerView")
  const request = service.sendComputerPrompt(owner, {
    id: "ordinary", sessionId: "session", items: [{ type: "text", text: "打开记事本" }], attachments: [],
  }, () => {}, new AbortController().signal)
  await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce())
  const call = submit.mock.calls[0] as unknown as [unknown, unknown, unknown, AbortSignal, AbortSignal]
  service.invalidateComputerView("other")
  expect(call[3].aborted).toBe(true)
  expect(call[4].aborted).toBe(false)
  expect(invalidated).toHaveBeenCalledExactlyOnceWith("other")
  pending.resolve()
  await expect(request).resolves.toBeUndefined()
})

it("shares the Computer bridge document identity across submissions with separate request lifetimes", async () => {
  const { service, connection } = serviceWithConnection()
  const owner = await bindComputerSession(service)
  const document = new AbortController()
  const submit = vi.fn((_id, _prompt, _authorize, _signal: AbortSignal) => Promise.resolve())
  const bridge = vi.spyOn(connection, "getComputerBridge").mockResolvedValue({ submit } as never)
  try {
    for (const id of ["first", "second"])
      await service.sendComputerPrompt(owner, {
        id, sessionId: "session", items: [{ type: "text", text: id }], attachments: [],
      }, () => {}, document.signal)
    expect(bridge.mock.calls.map(([, signal]) => signal)).toEqual([document.signal, document.signal])
    const [first, second] = submit.mock.calls.map(([, , , signal]) => signal)
    expect(first).not.toBe(second)
    await bindComputerSession(service, undefined, owner)
    expect(first?.aborted).toBe(true)
    expect(second?.aborted).toBe(true)
    expect(document.signal.aborted).toBe(false)
  } finally {
    service.subscriptions.clearAll()
  }
})

it.each(["hidden", "before-submit", "uncertain-submit", "stop"] as const)(
  "does not submit a regular message when the Computer path fails (%s)", async phase => {
    const { service, connection } = serviceWithConnection()
    const owner = await bindComputerSession(service)
    const plain = vi.fn().mockResolvedValue({})
    vi.spyOn(service, "agentClient").mockResolvedValue({ sessions: { admitPrompt: plain } } as never)
    const submit = vi.fn().mockRejectedValue(phase === "before-submit"
      ? new ComputerPromptNotSubmittedError("handshake timeout") : new Error("admission unknown"))
    vi.spyOn(connection, "getComputerBridge").mockImplementation(async () => {
      if (phase === "stop") {
        // The interruption calls the same fake client after revoking local admission.
        void service.interruptSession({ sessionId: "session" }).catch(() => {})
        throw new Error("setup stopped")
      }
      return { submit } as never
    })
    const result = service.sendComputerPrompt(owner, {
      id: "ordinary", sessionId: "session", items: [{ type: "text", text: "打开记事本" }], attachments: [],
    }, () => { if (phase === "hidden") throw new Error("hidden Desktop") }, new AbortController().signal)
    const message = { hidden: /hidden Desktop/, "before-submit": /handshake timeout/,
      "uncertain-submit": /admission unknown/, stop: /setup stopped/ }[phase]
    await expect(result).rejects.toThrow(message)
    expect(plain).not.toHaveBeenCalled()
    expect(submit).toHaveBeenCalledTimes(phase === "before-submit" || phase === "uncertain-submit" ? 1 : 0)
  }
)

it.each([
  ["missing bridge", undefined, /当前后台不支持电脑操作/],
  ["before submission", new ComputerPromptNotSubmittedError("handshake timeout"), /handshake timeout/],
  ["unknown admission", new Error("admission unknown"), /admission unknown/],
] as const)("keeps an explicitly requested Computer prompt on its original path (%s)", async (_phase, error, message) => {
  const { service, connection } = serviceWithConnection()
  const owner = await bindComputerSession(service)
  const admitPrompt = vi.fn().mockResolvedValue({})
  vi.spyOn(service, "agentClient").mockResolvedValue({ sessions: { admitPrompt } } as never)
  const submit = vi.fn().mockRejectedValue(error)
  vi.spyOn(connection, "getComputerBridge").mockResolvedValue((error ? { submit } : undefined) as never)
  try {
    const result = service.sendComputerPrompt(owner, {
      id: "requested", sessionId: "session", requireComputer: true,
      items: [{ type: "text", text: "打开记事本" }], attachments: [],
    }, () => {}, new AbortController().signal)
    await expect(result).rejects.toThrow(message)
    expect(admitPrompt).not.toHaveBeenCalled()
  } finally {
    service.subscriptions.clearAll()
  }
})

it.each(["switch", "reopen", "navigate", "destroy", "revoke", "replace"] as const)(
  "never revives a Computer submission whose binding changed during preparation (%s)", async change => {
    const { service, connection, invalidate } = serviceWithConnection()
    const grant = new AbortController()
    const owner = await bindComputerSession(service, grant.signal)
    const preparing = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const submit = vi.fn()
    vi.spyOn(connection, "getComputerBridge").mockImplementation(async authorize => {
      preparing.resolve()
      await resume.promise
      authorize()
      return { submit } as never
    })
    const input = { id: "input", sessionId: "session", items: [{ type: "text" as const, text: "打开记事本" }], attachments: [] }
    const request = service.sendComputerPrompt(owner, input, () => {}, new AbortController().signal)
    const rejected = expect(request).rejects.toThrow(/主聊天已失效/)
    try {
      await preparing.promise
      const old = service.bindings.getOwnerSessionToken(owner.id, "session")
      if (change === "navigate") {
        owner.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false } as never)
        owner.emit("did-navigate", {} as never, "vykor-desktop://app/index.html", -1, "")
      }
      if (change === "destroy") owner.emit("destroyed")
      if (change === "revoke") grant.abort()
      if (change === "replace") invalidate()
      if (change === "switch") await bindComputerSession(service, undefined, owner, "other")
      if (change !== "destroy") await bindComputerSession(service, undefined, owner)
      expect(old?.aborted).toBe(true)
      resume.resolve()
      await rejected
      expect(submit).not.toHaveBeenCalled()
    } finally {
      resume.resolve()
      service.subscriptions.clearAll()
    }
  }
)

it("uses the private reply only for a Computer approval delivered to the current primary session", async () => {
  const { service, connection } = serviceWithConnection()
  const reply = vi.spyOn(connection, "replyComputerApproval").mockResolvedValue()
  const authorize = vi.fn()
  const owner = await bindComputerSession(service)
  vi.spyOn(service.bindings, "getOwnerPermission").mockImplementation((ownerId, permissionId) =>
    ownerId === 43 && permissionId === "protected" ? {
      id: "protected", sessionId: "session", toolName: "Computer", status: "pending",
      payload: { computerApproval: true }, createdAt: 1, updatedAt: 1,
    } : undefined
  )
  const connect = vi.spyOn(service, "agentClient").mockRejectedValue(new Error("ordinary"))
  const approval = { sessionId: "session", permissionId: "protected", status: "approved" } as const
  await expect(service.replyPermission({ ...approval, decision: "session" }, owner, authorize)).rejects.toThrow(/仅接受本次/)
  await expect(service.replyPermission(approval, owner)).rejects.toThrow(/失效/)
  await service.replyPermission(approval, owner, authorize)
  expect(authorize).toHaveBeenCalledOnce()
  expect(reply).toHaveBeenCalledExactlyOnceWith("session", "protected", "approved")
  expect(connect).not.toHaveBeenCalled()
  await expect(service.replyPermission({ ...approval, permissionId: "ordinary" }, owner, authorize)).rejects.toThrow(/失效/)
  expect(connect).not.toHaveBeenCalled()
  expect(reply).toHaveBeenCalledOnce()
  service.subscriptions.clearAll()
})

it("accepts an ordinary tool reply only while the bound host Run is running", async () => {
  const { service } = serviceWithConnection()
  const permission = { id: "question", sessionId: "session", runId: "run", toolName: "AskUser", status: "pending",
    payload: {}, createdAt: 1, updatedAt: 1 } as const
  const run = { id: "run", sessionId: "session", status: "running", metadata: { hostPrivate: true }, createdAt: 1, updatedAt: 1 } as const
  const owner = await bindComputerSession(service, undefined, undefined, "session", { runs: [run], permissions: [permission] })
  const binding = service.bindings.primarySession(owner.id)!
  vi.spyOn(service, "agentClient").mockResolvedValue(binding.client as VykorClient)
  const dispatch = vi.spyOn(service.operations, "replyPermission").mockResolvedValue()
  const input = { sessionId: "session", permissionId: permission.id, status: "approved", decision: "once", answer: "yes" } as const
  try {
    await service.replyPermission(input, owner)
    expect(dispatch).toHaveBeenCalledExactlyOnceWith(binding.client, input, binding.signal)
    await bindComputerSession(service, undefined, owner, "session", { runs: [{ ...run, status: "completed" }], permissions: [permission] })
    await expect(service.replyPermission(input, owner)).rejects.toThrow(/失效/)
    expect(dispatch).toHaveBeenCalledOnce()
  } finally { service.subscriptions.clearAll() }
})

it.each(["switch-and-reopen", "navigate", "destroy", "revoke", "replace"] as const)(
  "never sends a long-lived host approval after its verified binding has changed (%s)", async phase => {
    const { service, invalidate } = serviceWithConnection()
    const grant = new AbortController()
    const owner = await bindComputerSession(service, grant.signal)
    const previous = service.bindings.primarySession(owner.id)!
    const ready = Promise.withResolvers<VykorClient>()
    vi.spyOn(service, "agentClient").mockReturnValue(ready.promise)
    vi.spyOn(service.bindings, "getOwnerPermission").mockReturnValue({
      id: "permission", sessionId: "session", runId: "run", toolName: "Shell",
      status: "pending", payload: {}, createdAt: 1, updatedAt: 1,
    })
    const dispatch = vi.spyOn(service.operations, "replyPermission").mockResolvedValue()
    const request = service.replyPermission({
      sessionId: "session", permissionId: "permission", status: "approved", decision: "session",
    }, owner)
    const rejected = expect(request).rejects.toThrow(/失效/)
    try {
      if (phase === "switch-and-reopen") {
        await bindComputerSession(service, undefined, owner, "other")
        await bindComputerSession(service, undefined, owner)
      }
      if (phase === "navigate") owner.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false } as never)
      if (phase === "destroy") owner.emit("destroyed")
      if (phase === "revoke") grant.abort()
      if (phase === "replace") invalidate()
      ready.resolve(previous.client as VykorClient)
      await rejected
      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      ready.resolve(previous.client as VykorClient)
      service.subscriptions.clearAll()
    }
  }
)

it("chooses, lists and previews a real local directory with no daemon connection", async () => {
  const rootPath = await mkdtemp(join(tmpdir(), "vykor-offline-workspace-"))
  try {
    await writeFile(join(rootPath, "offline.txt"), "available offline")
    const { service } = serviceWithConnection()
    const transport = vi.spyOn(service, "daemonTransport").mockRejectedValue(new Error("daemon stopped"))
    showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [rootPath] })

    const selected = await service.chooseProject({} as never)
    expect(selected).toMatchObject({ path: rootPath })
    await expect(service.readLocalProjectDirectory(rootPath)).resolves.toMatchObject({ path: rootPath })
    expect(await workspaceService.listFiles({ rootPath })).toMatchObject({
      entries: [{ path: "offline.txt", type: "file" }],
    })
    expect(await workspaceService.readFile({ rootPath, path: "offline.txt" })).toMatchObject({
      content: "available offline",
    })
    expect(transport).not.toHaveBeenCalled()
  } finally {
    await rm(rootPath, { recursive: true, force: true })
  }
})

it("recursively lists, previews and edits local project files while its session daemon is stopped", async () => {
  const root = await mkdtemp(join(tmpdir(), "vykor-session-files-"))
  let daemon: Awaited<ReturnType<typeof startVykorDaemon>> | undefined
  let agentClient: ReturnType<typeof vi.spyOn> | undefined
  try {
    const project = join(root, "project")
    const sessionDirectory = join(project, "task")
    await mkdir(project)
    await mkdir(join(sessionDirectory, "nested"), { recursive: true })
    await writeFile(join(project, "same.txt"), "project version")
    await writeFile(join(project, "project-only.txt"), "")
    await writeFile(join(sessionDirectory, "same.txt"), "agent version")
    await writeFile(join(sessionDirectory, "nested", "agent-only.txt"), "")

    daemon = await startVykorDaemon({
      host: "127.0.0.1", port: 0, storePath: join(root, "test.db"), logger: () => {},
    })
    const options = { baseUrl: daemon.listen.url }
    const client = new VykorClient(options)
    const { project: { id: projectId } } = await client.projects.inspect({ path: project })
    const session = await client.sessions.create({ projectId, cwd: sessionDirectory, model: "fixture" })
    await daemon.server.close()
    agentClient = vi.spyOn(desktopSessionService, "agentClient").mockRejectedValue(new Error("daemon stopped"))
    const listing = await workspaceService.listFiles({ rootPath: project })
    expect(listing.entries.map((entry) => entry.path)).toContain("task/nested/agent-only.txt")
    const file = { rootPath: project, path: join(session.cwd, "same.txt") }
    expect(await workspaceService.readFile(file)).toMatchObject({ scope: "project", content: "agent version" })
    expect(await workspaceService.writeFile({ ...file, originalContent: "agent version", content: "edited" }))
      .toMatchObject({ scope: "project", content: "edited" })
    expect(await workspaceService.readFile(file)).toMatchObject({ content: "edited" })
    expect(await workspaceService.readFile({ rootPath: project, path: "same.txt" })).toMatchObject({
      content: "project version",
    })
    expect(agentClient).not.toHaveBeenCalled()
  } finally {
    agentClient?.mockRestore()
    await daemon?.server.close()
    await rm(root, { recursive: true, force: true })
  }
})

const worktreeEnvironments = process.platform === "win32" && process.env.VYKOR_TEST_WSL === "1"
  ? ["native", "wsl"] : ["native"]

it.each(worktreeEnvironments)("reads a real Desktop Git worktree using the %s session environment", async environment => {
  const root = await mkdtemp(join(tmpdir(), "vykor-worktree-session-"))
  let daemon: Awaited<ReturnType<typeof startVykorDaemon>> | undefined
  const mocks: Array<{ mockRestore(): void }> = []
  try {
    vi.stubEnv("VYKOR_AGENT_ENVIRONMENT", environment)
    const project = join(root, "project")
    await mkdir(project)
    const git = (...args: string[]) => execFileSync("git", ["-C", project, ...args], { windowsHide: true, stdio: "pipe" })
    git("init", "--quiet")
    await writeFile(join(project, "same.txt"), "project version")
    git("add", ".")
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "--quiet", "-m", "fixture")
    await mkdir(join(project, ".vykor"), { recursive: true })
    await writeFile(join(project, ".vykor", "settings.json"), JSON.stringify({
      permission: { mode: "plan" }, sandbox: { enabled: false },
    }))

    daemon = await startVykorDaemon({
      host: "127.0.0.1", port: 0, storePath: join(root, "test.db"), logger: () => {},
      token: "worktree-fixture", executionSurface: "desktop_managed",
    })
    const options = { baseUrl: daemon.listen.url, token: "worktree-fixture" }
    const client = new VykorClient(options)
    const transport = new HttpTransport(options)
    mocks.push(vi.spyOn(desktopSessionService, "agentClient").mockResolvedValue(client))
    mocks.push(vi.spyOn(desktopSessionService, "daemonTransport").mockResolvedValue(transport))
    const { project: { id: projectId } } = await client.projects.inspect({ path: project })
    const grant = await client.sessionAccess.issue({ projectIds: [projectId], operations: ["create"] })
    const scoped = new VykorClient({ baseUrl: options.baseUrl, token: grant.token })
    const { session } = await scoped.session.create({
      sessionID: "ordinary-" + randomUUID(), projectId, location: "worktree",
    })
    expect(session.projectId).toBe(projectId)
    expect(session.cwd).not.toBe(project)
    expect(session.metadata.runtime).toMatchObject({ approvalMode: "ask", workMode: "plan" })
    await writeFile(join(session.cwd, "same.txt"), "worktree version")
    await writeFile(join(session.cwd, "worktree-only.txt"), "")
    expect((await workspaceService.listFiles({ rootPath: session.cwd })).entries)
      .toContainEqual(expect.objectContaining({ path: "worktree-only.txt" }))
    expect(await workspaceService.readFile({ rootPath: session.cwd, path: "same.txt" }))
      .toMatchObject({ content: "worktree version" })
    expect((await scoped.file.list({ sessionID: session.id, path: "." })).entries)
      .toContainEqual(expect.objectContaining({ path: "worktree-only.txt" }))
    if (process.platform === "win32" || process.platform === "linux") {
      expect(await scoped.file.readText({ sessionID: session.id, path: "same.txt" }))
        .toMatchObject({ content: "worktree version" })
    }
    await expect(client.sessions.create({
      projectId, cwd: session.cwd, model: "fixture", metadata: session.metadata,
    })).rejects.toThrow("Session cwd must be within the project directory")

    await writeFile(join(project, ".vykor", "settings.json"), JSON.stringify({ permission: { mode: "full_access" } }))
    expect((await client.runtime.getDefaults()).approvalMode).toBe("ask")
    const { session: next } = await scoped.session.create({
      sessionID: "ordinary-" + randomUUID(), projectId, location: "current",
    })
    expect(next.metadata.runtime).toMatchObject({ approvalMode: "full_access", workMode: "execute" })
  } finally {
    for (const mock of mocks) mock.mockRestore()
    vi.unstubAllEnvs()
    await daemon?.server.close()
    await rm(root, { recursive: true, force: true })
  }
})
function serviceWithConnection() {
  const connection = new DaemonConnectionService()
  const listeners = new Set<() => void>()
  vi.spyOn(connection, "onInvalidated").mockImplementation((listener) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  })
  return {
    service: new DesktopSessionService(connection),
    connection,
    invalidate: () => { for (const listener of listeners) listener() },
  }
}

async function bindComputerSession(
  service: DesktopSessionService,
  scopedSignal?: AbortSignal,
  owner = Object.assign(new EventEmitter(), { id: 43, isDestroyed: () => false, send: vi.fn() }) as unknown as Electron.WebContents,
  sessionId = "session",
  records: Partial<Pick<SessionStateSnapshot, "runs" | "permissions">> = {},
) {
  const snapshot: SessionStateSnapshot = {
    cursor: 1,
    session: { id: sessionId, title: "记事本", cwd: "D:/repo", model: "fixture", status: "idle", createdAt: 1, updatedAt: 1, metadata: {} },
    inputs: [], messages: [], parts: [], runs: [], attempts: [], permissions: [], tasks: [], ...records,
  }
  const client = {
    sessions: { getState: async () => snapshot },
    events: {
      list: async () => [],
      stream: async function* ({ signal }: { signal?: AbortSignal }) {
        if (signal && !signal.aborted)
          await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
      },
    },
  }
  await service.subscriptions.openSession(client, owner, sessionId, { client, scopedSignal })
  return owner
}
