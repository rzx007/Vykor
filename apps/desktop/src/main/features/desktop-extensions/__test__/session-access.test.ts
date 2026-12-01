import { EventEmitter } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { SessionMessagePartRecord, VykorClientState } from "@rzx/client"
import { CURRENT_PROTOCOL_VERSION, type DesktopContributionCatalog, type DesktopContributionEntry, type DesktopContributionResource } from "@vykor/protocol"
import { IpcChannels, IpcEvents } from "../../../../shared/ipc-channels"
import { sessionIpcContribution } from "../../session/ipc"
import { desktopSessionService } from "../../session/session-service"
import { DesktopExtensionService } from "../service"
import { ExtensionPreferences } from "../preferences"
import { DesktopExtensionDocumentStore } from "../documents"
import { WindowDocumentBudget } from "../../plugin-apps/isolated-documents"
import { hashAsset } from "../start-visual-assets"
import {
  readExtensionMessages,
  readExtensionSummary,
  readExtensionTool,
  sessionToolPart,
} from "../session-access"

const message = (seq: number, role: "user" | "assistant" | "system" = "user") => ({
  id: "m" + seq,
  seq,
  role,
  sessionId: "chat",
  createdAt: 1,
  updatedAt: 1,
  metadata: { secret: "private" },
})
const part = (
  seq: number,
  type: SessionMessagePartRecord["type"],
  text: string,
  id = "p" + seq
) => ({
  id,
  messageId: "m" + seq,
  sessionId: "chat",
  seq,
  type,
  text,
  status: "completed" as const,
  createdAt: 1,
  updatedAt: 1,
  metadata: {},
})
function chat() {
  const messages = Array.from({ length: 112 }, (_, i) => message(i + 1))
  const partsByMessageId = Object.fromEntries(
    messages.map((m) => [m.id, [part(m.seq, "text", "正文 " + m.seq)]])
  )
  messages.unshift(message(0, "system"))
  partsByMessageId.m1.push(part(1, "reasoning", "hidden"), part(1, "attachment", "file"))
  partsByMessageId.m2.push({ ...part(2, "tool", "", "tool") })
  partsByMessageId.m3[0]!.text = "x".repeat(30000)
  return {
    sessionId: "chat",
    token: {},
    client: {},
    state: {
      lastSeq: 555,
      buckets: {
        chat: {
          inputs: [],
          session: {
            id: "chat",
            title: "标题",
            status: "idle",
            metadata: { private: "key" },
            createdAt: 1,
            updatedAt: 2,
          },
          messages,
          partsByMessageId,
        },
      },
    } as unknown as VykorClientState,
  }
}
describe("desktop extension primary session projections", () => {
  it("paginates sorted user-visible content without metadata or reasoning and bounds text", () => {
    const current = chat(),
      first = readExtensionMessages(current, {}, "a")
    expect(first.messages).toHaveLength(50)
    expect(first.messages[0]).toMatchObject({ id: "m1", text: "正文 1", tools: [] })
    expect(first.messages[2]?.truncated).toBe(true)
    expect(JSON.stringify(first)).not.toMatch(/hidden|private|metadata|reasoning/)
    expect(readExtensionSummary(current)).toEqual({
      title: "标题",
      status: "idle",
      messageCount: 112,
      createdAt: 1,
      updatedAt: 2,
      cursor: 555,
    })
    const second = readExtensionMessages(current, { cursor: first.nextCursor, limit: 100 }, "a")
    expect(second.messages[0]?.seq).toBe(51)
    expect(second.nextCursor).toBeNull()
    expect(() => readExtensionMessages(current, { cursor: first.nextCursor }, "b")).toThrow()
  })
  it("skips hidden transcript inputs and strips appended browser data from visible user text", () => {
    const current = chat(),
      bucket = current.state.buckets.chat!
    bucket.messages[1]!.inputId = "external"
    bucket.inputs.push({
      id: "external",
      sessionId: "chat",
      seq: 1,
      delivery: "queue",
      items: [],
      content: "internal",
      attachments: [],
      createdAt: 1,
      metadata: { approvalInstructionSource: "external" },
    })
    bucket.messages[2]!.metadata.transcriptVisibility = "hidden"
    bucket.partsByMessageId.m3![0]!.text =
      '只读正文\n\n<browser_annotations>\n{"url":"private","annotations":[]}\n</browser_annotations>'
    const page = readExtensionMessages(current, { limit: 1 }, "scope")
    expect(page.messages[0]).toMatchObject({ id: "m3", text: "只读正文" })
    expect(readExtensionSummary(current).messageCount).toBe(110)
  })
  it("checks membership of exact tool records and removes private payloads", () => {
    const current = chat(),
      record = sessionToolPart(current, "m2", "tool")
    expect(() => sessionToolPart(current, "m1", "tool")).toThrow()
    expect(() => sessionToolPart(current, "m2", "p2")).toThrow()
    expect(() => readExtensionTool(record, { ...record, sessionId: "other" })).toThrow()
    expect(() =>
      readExtensionTool(record, { ...record, metadata: { transcriptVisibility: "hidden" } })
    ).toThrow()
    const detail = readExtensionTool(record, {
      ...record,
      input: { query: "test" },
      output: {
        content: [
          { type: "text", text: "done" },
          { type: "image", data: "private" },
        ],
        _meta: "private",
        appData: "private",
      },
    })
    expect(JSON.stringify(detail)).toContain("done")
    expect(JSON.stringify(detail)).not.toContain("private")
  })
})

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
function host(connected?: { primarySession: () => ReturnType<typeof desktopSessionService.bindings.primarySession>; client: object }) {
  const dir = mkdtempSync(join(tmpdir(), "desktop-session-"))
  const prefs = new ExtensionPreferences(dir),
    docs = new DesktopExtensionDocumentStore(new WindowDocumentBudget())
  const html = Buffer.from("<!doctype html><p>记录</p>")
  const caps = [
    "render",
    "session.readSummary",
    "session.readContent",
    "navigation.revealMessage",
    "composer.insert",
  ].map((cap) => "desktop:" + cap)
  const resource = {
    resourceId: "record:html",
    mimeType: "text/html" as const,
    sha256: hashAsset(html),
  }
  const base: DesktopContributionEntry = {
    id: "record",
    pluginId: "example",
    title: "Read",
    scope: "user",
    version: "1",
    packageDigest: "0".repeat(64),
    placement: "conversation.view",
    html: resource,
    requiredCapabilities: caps,
    approvedCapabilities: caps,
  }
  const state = {
    primary: chat(),
    revision: 1,
    settingsByPlugin: {
      example: [
        { id: "filter", type: "enum", title: "Filter", default: "all", options: ["all", "user"] },
      ],
    } satisfies DesktopContributionCatalog["settingsByPlugin"],
    entries: [
      base,
      { ...base, id: "panel", placement: "tools.panel" },
      { ...base, id: "follow", placement: "shell.floating", followSession: true },
      { ...base, id: "cfg", placement: "settings.extension" },
      { ...base, id: "open", placement: "composer.above", targetId: "panel" },
    ] as DesktopContributionEntry[],
  }
  let onUpdate: ((owner: number) => void) | undefined,
    nextFrame = 1
  const observe = vi.fn((listener: (owner: number) => void) => {
    onUpdate = listener
    return () => {
      onUpdate = undefined
    }
  })
  const changed = vi.fn()
  const componentRevoked = vi.fn()
  const detail = vi.fn(async (_session: string, _message: string, _part: string, _signal: AbortSignal) =>
    sessionToolPart(state.primary, "m2", "tool"))
  const catalog = vi.fn(async () => ({
    contributions: state.entries,
    settingsByPlugin: state.settingsByPlugin,
    diagnostics: [],
    revision: state.revision,
  }))
  const bytes = vi.fn(async (): Promise<DesktopContributionResource & { bytes: Uint8Array<ArrayBuffer> }> =>
    ({ ...resource, bytes: html }))
  const grantSignal = new AbortController().signal
  const service = new DesktopExtensionService({
    preferences: prefs,
    defaultStorePath: dir,
    documents: docs,
    ownerEpoch: (id) => (id === 5 ? 0 : undefined),
    primarySession: connected?.primarySession ?? (() => ({
      ...state.primary,
      getMessagePart: (messageId, partId, signal) => detail(state.primary.sessionId, messageId, partId, signal),
    })),
    onSessionUpdate: observe,
    sessionChanged: changed,
    componentRevoked,
    changed: () => {},
    chooseFile: async () => null,
    getConnection: async () => ({
      client: connected?.client ?? state.primary.client,
      signal: grantSignal,
      storePath: dir,
      resources: {
        catalog,
        readResource: bytes,
        async *subscribe({ signal } = {}) {
          yield { revision: state.revision }
          if (!signal?.aborted) await new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }))
        },
      },
    }),
  })
  cleanups.push(() => {
    service.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  const key = (id: string) => ({ id, sourceKey: prefs.sourceKey(dir), pluginId: "example" })
  service.setSessionRoute(5, { sessionId: "chat" })
  async function open(id: string, sessionId = state.primary.sessionId) {
    const frame = await service.mount(5, {
      key: key(id),
      expectedPackageDigest: base.packageDigest,
      sessionId,
    })
    expect(
      docs.authorizeRequest({
        url: frame.url,
        method: "GET",
        resourceType: "subFrame",
        ownerId: 5,
        frameTreeNodeId: ++nextFrame,
        parentFrameTreeNodeId: 1,
        mainFrameTreeNodeId: 1,
      })
    ).toBe(true)
    docs.respond(new Request(frame.url))
    await service.handshake(5, frame)
    service.setFrameVisible(5, { bindingId: frame.bindingId, visible: true })
    return frame.bindingId
  }
  const request = (bindingId: string, method: string, params?: unknown) =>
    service.request(5, {
      bindingId,
      request: { version: 1, id: "1", method, params },
      surface: { visible: true, width: 1, height: 1, pixelRatio: 1 },
      context: { theme: "dark", reducedMotion: false, page: "conversation" },
    })
  return {
    state,
    service,
    key,
    open,
    request,
    detail,
    catalog,
    bytes,
    changed,
    componentRevoked,
    observe,
    emit: () => onUpdate?.(5),
    listening: () => !!onUpdate,
  }
}
it("binds a scoped primary opened through IPC to extension reads without forwarding chat updates", async () => {
  vi.useFakeTimers()
  const mainFrame = { url: "vykor-desktop://app/index.html#/" }
  const owner = Object.assign(new EventEmitter(), {
    id: 5, mainFrame, isDestroyed: () => false, send: vi.fn(),
  })
  const connections = desktopSessionService.connection
  const listWorkflows = vi.fn(async () => ({ jobs: [], errors: [] }))
  const nativeClient = { jobs: { list: listWorkflows } }
  vi.spyOn(connections, "getClient").mockResolvedValue(nativeClient as never)
  const token = "vks1_" + "a".repeat(64)
  const revoke = vi.fn(async () => new Response(null, { status: 204 }))
  vi.spyOn(desktopSessionService, "daemonTransport").mockResolvedValue({
    baseUrl: "http://127.0.0.1:4310",
    ensureProtocol: async () => ({ features: { scopedSessionReads: 2 } }),
    request: async () => ({ id: "grant", token, expiresAt: Date.now() + 60_000 }),
    requestResponse: revoke,
  } as never)
  const { subscriptions, bindings } = desktopSessionService
  const snapshots = vi.fn()
  const stopSnapshots = subscriptions.onOwnerSnapshot(snapshots)
  cleanups.push(() => { owner.emit("destroyed"); stopSnapshots() })
  const h = host({ client: nativeClient, primarySession: () => bindings.primarySession(owner.id) })
  const bucket = h.state.primary.state.buckets.chat!
  const session = { ...bucket.session!, cwd: "D:/repo", model: "fixture" }
  const permission = {
    id: "computer-approval", sessionId: session.id, toolName: "Computer", status: "pending",
    payload: { computerApproval: true }, createdAt: 1, updatedAt: 1,
  }
  const changed = {
    id: "e556", seq: 556, schemaVersion: 1, type: "session.updated", sessionId: session.id,
    createdAt: 3, payload: { session: { ...session, title: "实时标题", updatedAt: 3 } },
  }
  const part = sessionToolPart(h.state.primary, "m2", "tool")
  const parts = Object.values(bucket.partsByMessageId).flat().filter(value => value.type === "text" || value.type === "tool")
  const detail = vi.fn(async (signal: AbortSignal) => {
    signal.throwIfAborted()
    return Response.json({ part: { ...part, output: { result: "scoped detail" } } })
  })
  const pendingSnapshot = Promise.withResolvers<Response>()
  const snapshotRequested = Promise.withResolvers<void>()
  let snapshotCount = 0
  const lateReads: Array<{ signal: AbortSignal; resolve: (response: Response) => void }> = []
  let race = false
  let closeStream: (() => void) | undefined
  const recovered = Promise.withResolvers<Response>()
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const url = new URL(input)
    const headers = new Headers(init.headers)
    expect(headers.get("origin")).toBe("vykor-desktop://app")
    if (url.pathname === "/capabilities") return Response.json({
      serverVersion: "fixture", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: { scopedSessionReads: 2 },
    })
    expect(headers.get("authorization")).toBe("Bearer " + token)
    if (race && /^\/sessions\/(chat|other)\/state$/.test(url.pathname)) return new Promise<Response>(resolve => {
      lateReads.push({ signal: init.signal!, resolve })
    })
    if (url.pathname === "/sessions/chat/state") {
      if (++snapshotCount > 1) return recovered.promise
      snapshotRequested.resolve()
      return pendingSnapshot.promise
    }
    if (url.pathname === "/sessions/outside/state")
      return Response.json({ error: "Session is outside the credential scope" }, { status: 403 })
    if (url.pathname === "/sessions/chat/messages/m2/parts/tool") return detail(init.signal!)
    expect(url.pathname).toBe("/events/stream")
    expect(url.searchParams.get("sessionId")).toBe("chat")
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(changed)}\n\n`))
      const close = () => { controller.close(); init.signal!.removeEventListener("abort", close) }
      closeStream = close
      init.signal!.addEventListener("abort", close, { once: true })
    } }), { headers: { "content-type": "text/event-stream" } })
  })
  const handlers = sessionIpcContribution.register({
    paths: {}, windowManager: { getMain: () => ({ webContents: owner }) },
  } as never)
  const event = { sender: owner, senderFrame: mainFrame } as never
  const openSession = handlers.find(item => item.channel === IpcChannels.sessionBindHost)!
  await expect(openSession.handler({ sender: owner, senderFrame: { ...mainFrame } } as never, "chat")).rejects.toThrow(/可信主窗口/)
  await expect(openSession.handler({ sender: owner, senderFrame: { url: "vykor-preview://local/file" } } as never, "chat")).rejects.toThrow(/可信主窗口/)
  await expect(openSession.handler(event, { sessionId: "chat", runId: "forged", connected: true })).rejects.toThrow(/会话 ID/)
  const openTemporary = handlers.find(item => item.channel === IpcChannels.sessionOpenTemporary)!
  await expect(openTemporary.handler(event, "chat")).rejects.toThrow(/临时会话的访问权/)
  const unbind = handlers.find(item => item.channel === IpcChannels.sessionUnbindHost)!
  expect(() => unbind.handler({ sender: owner, senderFrame: { ...mainFrame } } as never)).toThrow(/可信主窗口/)
  const readWorkflows = handlers.find(item => item.channel === IpcChannels.workflowRead)!
  const opening = openSession.handler(event, "chat")
  await snapshotRequested.promise
  const workflow = expect(readWorkflows.handler(event, { sessionId: "chat" }))
    .resolves.toMatchObject({ sessionId: "chat", runs: [] })
  try {
    expect(bindings.getOwnerSessionId(owner.id)).toBeUndefined()
    expect(bindings.getOwnerSessionToken(owner.id, session.id)).toBeUndefined()
    expect(listWorkflows).not.toHaveBeenCalled()
  } finally {
    pendingSnapshot.resolve(Response.json({
      cursor: 555, session, messages: bucket.messages, parts,
      inputs: [], runs: [], attempts: [], permissions: [permission], tasks: [],
    }))
    await expect(opening).resolves.toBeUndefined()
    await workflow
  }
  expect(listWorkflows).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "chat" }))
  expect(bindings.getOwnerSessionToken(owner.id, session.id)).toBeDefined()
  expect(bindings.getImageSessionToken(owner.id, session.id)).toBeUndefined()
  expect(bindings.getOwnerPermission(owner.id, permission.id)).toEqual(permission)
  const binding = await h.open("record")
  await expect(h.request(binding, "session.readTool", { messageId: "m2", partId: "tool" }))
    .resolves.toMatchObject({ output: { result: "scoped detail" } })
  expect(detail).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(100)
  expect(snapshots).toHaveBeenCalledWith(owner.id, expect.objectContaining({
    session: expect.objectContaining({ title: "实时标题" }),
  }))
  expect(owner.send.mock.calls.filter(([channel]) => channel === IpcEvents.sessionUpdated)).toEqual([])

  const page = await h.request(binding, "session.readMessages", { limit: 1 }) as { nextCursor: string }
  expect(page.nextCursor).toBeTruthy()
  const draft = await h.request(binding, "composer.insert", { text: "断线前的草稿" }) as { actionId: string }
  const started = Promise.withResolvers<AbortSignal>()
  detail.mockImplementationOnce(signal => {
    started.resolve(signal)
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
  })
  const pending = expect(h.request(binding, "session.readTool", { messageId: "m2", partId: "tool" })).rejects.toThrow()
  const signal = await started.promise
  closeStream!()
  await vi.advanceTimersByTimeAsync(1)
  expect(bindings.getOwnerSessionToken(owner.id, session.id)).toBeUndefined()
  expect(signal.aborted).toBe(true)
  await pending
  await expect(h.request(binding, "session.readMessages", { cursor: page.nextCursor })).rejects.toThrow()
  const confirmOldDraft = { bindingId: binding, actionId: draft.actionId }
  recovered.resolve(Response.json({
    cursor: 556, session, messages: bucket.messages, parts,
    inputs: [], runs: [], attempts: [], permissions: [permission], tasks: [],
  }))
  await vi.advanceTimersByTimeAsync(300)
  expect(bindings.getOwnerSessionToken(owner.id, session.id)).toBeDefined()
  await expect(h.service.confirmSessionAction(owner.id, confirmOldDraft)).rejects.toThrow()
  await expect(h.request(binding, "session.readMessages", { cursor: page.nextCursor })).rejects.toThrow()
  await expect(h.request(binding, "session.readSummary")).resolves.toMatchObject({ title: "标题" })

  const renew = handlers.find(item => item.channel === IpcChannels.sessionReadAccess)!
  await renew.handler(event, true)
  expect(bindings.getOwnerSessionToken(owner.id, session.id)).toBeUndefined()
  await expect(h.request(binding, "session.readSummary")).rejects.toThrow()
  await expect(openSession.handler(event, "outside")).rejects.toMatchObject({ status: 403 })
  expect(bindings.getOwnerSessionToken(owner.id, "outside")).toBeUndefined()

  race = true
  const openingAgain = (id: string) => Promise.resolve(openSession.handler(event, id))
    .then(() => "bound", () => "superseded")
  const openings: Array<Promise<string>> = []
  let originalWait: Promise<unknown> | undefined
  for (const id of ["chat", "other", "chat", "chat"]) {
    openings.push(openingAgain(id))
    await vi.waitFor(() => expect(lateReads).toHaveLength(openings.length))
    if (openings.length === 1)
      originalWait = expect(subscriptions.waitForPendingHostBinding(owner.id, "chat")).rejects.toThrow()
  }
  expect(bindings.primarySession(owner.id)).toBeUndefined()
  expect(lateReads.map(read => read.signal.aborted)).toEqual([true, true, true, false])
  await originalWait
  const respond = (index: number, id: string, title: string) => lateReads[index]!.resolve(Response.json({
    cursor: 600 + index, session: { ...session, id, title }, messages: [], parts: [],
    inputs: [], runs: [], attempts: [], permissions: [], tasks: [],
  }))
  const waiting = subscriptions.waitForPendingHostBinding(owner.id, "chat")
  respond(3, "chat", "Latest selection")
  await expect(waiting).resolves.toBeUndefined()
  expect(await openings[3]).toBe("bound")
  const selected = bindings.primarySession(owner.id)
  respond(0, "chat", "First selection")
  respond(1, "other", "Different selection")
  respond(2, "chat", "Previous selection")
  expect(await Promise.all(openings.slice(0, 3))).toEqual(["superseded", "superseded", "superseded"])
  expect(bindings.primarySession(owner.id)).toBe(selected)
  expect(bindings.getOwnerSessionRecord(owner.id)?.title).toBe("Latest selection")
  await unbind.handler(event)
  expect(selected?.signal.aborted).toBe(true)
})

it("rejects same-page component execution even when the package has native approval", async () => {
  const h = host()
  const bytes = Buffer.from('import React from "react"; export default React.Fragment')
  const component = { resourceId: "templates:component", mimeType: "text/javascript" as const, sha256: hashAsset(bytes) }
  const caps = ["desktop:render", "desktop:nativeComponent", "desktop:composer.insert"]
  const entry: DesktopContributionEntry = { ...h.state.entries[0]!, id: "templates", html: undefined,
    placement: "composer.toolbar.left", component, requiredCapabilities: caps, approvedCapabilities: caps }
  h.state.entries.push(entry)
  h.bytes.mockResolvedValue({ ...component, bytes })
  const { connectionGeneration } = await h.service.snapshot(5)
  const input = { key: h.key(entry.id), expectedPackageDigest: entry.packageDigest, sessionId: "chat", expectedConnectionGeneration: connectionGeneration }
  await expect(h.service.mountComponent(5, input)).rejects.toThrow("desktop_extension_native_component_unsupported")
  await expect(h.service.mount(5, input)).rejects.toThrow("desktop_extension_native_component_unsupported")
})
it("pins primary-session views and isolates per-session state and page cursors", async () => {
  const h = host(),
    original = h.state.primary,
    first = await h.open("record")
  const follow = await h.open("follow")
  const page = (await h.request(first, "session.readMessages", { limit: 1 })) as {
    nextCursor: string
  }
  await h.request(first, "state.write", { value: "A" })
  await expect(
    h.request(first, "session.readSummary", { sessionId: "elsewhere" })
  ).rejects.toThrow()
  await expect(
    h.service.mount(5, {
      key: h.key("panel"),
      expectedPackageDigest: "0".repeat(64),
      sessionId: "elsewhere",
    })
  ).rejects.toThrow()
  h.service.setSessionRoute(5, { sessionId: null })
  await expect(h.request(first, "session.readSummary")).rejects.toThrow()
  await expect(h.request(follow, "session.readSummary")).resolves.toBeNull()
  const secondState = chat()
  h.state.primary = {
    ...secondState,
    client: original.client,
    sessionId: "B",
    state: JSON.parse(JSON.stringify(secondState.state).replaceAll('"chat"', '"B"')),
  }
  h.service.setSessionRoute(5, { sessionId: "B" })
  const other = await h.open("record")
  await expect(h.request(other, "state.read")).resolves.toBeNull()
  await expect(
    h.request(other, "session.readMessages", { cursor: page.nextCursor })
  ).rejects.toThrow()
  h.state.primary = { ...original, token: {} }
  h.service.setSessionRoute(5, { sessionId: "chat" })
  await expect(h.request(first, "state.read")).resolves.toBe("A")
  await expect(
    h.request(first, "session.readMessages", { cursor: page.nextCursor })
  ).rejects.toThrow()
})
it("reads the catalog once for a message page and again after fetching tool details", async () => {
  const h = host()
  const view = await h.open("record")
  h.catalog.mockClear()
  await expect(h.request(view, "session.readMessages")).resolves.toHaveProperty("messages")
  expect(h.catalog).toHaveBeenCalledTimes(1)
  h.catalog.mockClear()
  await expect(h.request(view, "session.readTool", { messageId: "m2", partId: "tool" }))
    .resolves.toMatchObject({ messageId: "m2", partId: "tool" })
  expect(h.catalog).toHaveBeenCalledTimes(2)
  expect(h.detail).toHaveBeenCalledTimes(1)
})
it("fences pending tool responses across a same-name connection replacement and a partial grant revocation", async () => {
  const h = host()
  let view = await h.open("record")
  await expect(
    h.request(view, "session.readTool", { messageId: "m1", partId: "tool" })
  ).rejects.toThrow()
  expect(h.detail).not.toHaveBeenCalled()
  for (const change of ["reconnect", "revoke"]) {
    let release!: (part: SessionMessagePartRecord) => void, started!: () => void
    const ready = new Promise<void>((r) => {
      started = r
    })
    h.detail.mockImplementationOnce(
      () =>
        new Promise((r) => {
          release = r
          started()
        })
    )
    const waiting = h.request(view, "session.readTool", { messageId: "m2", partId: "tool" })
    await ready
    if (change === "reconnect") h.state.primary = { ...h.state.primary, client: {}, token: {} }
    else {
      h.state.revision++
      h.state.entries = h.state.entries.map((row) => ({
        ...row,
        approvedCapabilities: row.approvedCapabilities.filter(
          (c) => c !== "desktop:session.readContent"
        ),
      }))
    }
    release(sessionToolPart(h.state.primary, "m2", "tool"))
    await expect(waiting).rejects.toThrow()
    await h.service.snapshot(5)
    if (change === "reconnect") {
      await expect(h.request(view, "session.readSummary")).rejects.toThrow()
      view = await h.open("record")
    }
  }
  await expect(h.request(view, "session.readSummary")).resolves.toMatchObject({ title: "标题" })
  await expect(h.request(view, "session.readMessages")).rejects.toThrow()
  await expect(h.request(view, "navigation.revealMessage", { messageId: "m1" })).rejects.toThrow()
})
it("coalesces both subscribed views over one primary listener and removes it on close", async () => {
  vi.useFakeTimers()
  const h = host(),
    a = await h.open("record"),
    b = await h.open("panel")
  await h.request(a, "session.subscribe")
  await h.request(b, "session.subscribe")
  expect(h.observe).toHaveBeenCalledTimes(1)
  h.state.primary.state.lastSeq++
  h.emit()
  h.emit()
  h.emit()
  await vi.advanceTimersByTimeAsync(199)
  expect(h.changed).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(h.changed.mock.calls).toEqual([
    [5, a],
    [5, b],
  ])
  h.service.setFrameVisible(5, { bindingId: a, visible: false })
  h.state.primary.state.lastSeq++
  h.emit()
  h.service.release(5, { bindingId: b })
  await vi.advanceTimersByTimeAsync(200)
  expect(h.changed).toHaveBeenCalledTimes(2)
  expect(h.listening()).toBe(false)
})

it("delivers the latest session update after the catalog can be verified again", async () => {
  const h = host()
  const view = await h.open("record")
  await h.request(view, "session.subscribe")
  h.catalog.mockRejectedValueOnce(new Error("offline"))
  await expect(h.service.snapshot(5)).resolves.toMatchObject({ online: false })
  h.state.primary.state.lastSeq++
  h.emit()
  await new Promise(resolve => setTimeout(resolve, 250))
  expect(h.changed).not.toHaveBeenCalled()
  await expect(h.service.snapshot(5)).resolves.toMatchObject({ online: true })
  await vi.waitFor(() => expect(h.changed).toHaveBeenCalledExactlyOnceWith(5, view))
})
it("consumes action tickets once, rejects changed session or grants, and validates plugin-wide settings", async () => {
  const h = host(),
    a = await h.open("record"),
    b = await h.open("cfg")
  await expect(
    h.service.actionTarget(5, { key: h.key("open"), sessionId: "chat" })
  ).resolves.toEqual(h.key("panel"))
  await expect(
    h.service.actionTarget(5, { key: h.key("open"), sessionId: "other" })
  ).rejects.toThrow()
  const ask = async (method: string, params: unknown) =>
    (await h.request(a, method, params)) as { actionId: string }
  const nav = await ask("navigation.revealMessage", { messageId: "m2" })
  const ticket = { bindingId: a, actionId: nav.actionId }
  await expect(h.service.confirmSessionAction(5, ticket)).resolves.toEqual({
    sessionId: "chat",
    messageId: "m2",
  })
  await expect(h.service.confirmSessionAction(5, ticket)).rejects.toThrow()
  const insert = await ask("composer.insert", { text: "new draft" })
  await expect(ask("navigation.revealMessage", { messageId: "m2" })).rejects.toThrow()
  h.service.setFrameVisible(5, { bindingId: a, visible: false })
  await expect(
    h.service.confirmSessionAction(5, { bindingId: a, actionId: insert.actionId })
  ).rejects.toThrow()
  h.service.setFrameVisible(5, { bindingId: a, visible: true })
  const revoked = await ask("composer.insert", { text: "other" })
  h.state.revision++
  await expect(
    h.service.confirmSessionAction(5, { bindingId: a, actionId: revoked.actionId })
  ).rejects.toThrow()
  await expect(h.request(b, "session.readSummary")).rejects.toThrow()
  await expect(h.request(a, "settings.write", { id: "filter", value: "user" })).rejects.toThrow()
  await h.request(b, "settings.write", { id: "filter", value: "user" })
  await expect(h.request(a, "settings.read")).resolves.toEqual({ filter: "user" })
  await expect(h.request(b, "settings.write", { id: "filter", value: "invalid" })).rejects.toThrow()
  await expect(h.request(a, "settings.read")).resolves.toEqual({ filter: "user" })
  h.state.settingsByPlugin = {
    example: [{ id: "language", type: "enum", title: "Language", default: "en", options: ["en", "zh"] }],
  }
  await expect(h.request(a, "settings.read")).resolves.toEqual({ language: "en" })
  await expect(h.request(b, "settings.write", { id: "filter", value: "all" })).rejects.toThrow()
  h.state.entries = []
  const revokedSnapshot = await h.service.snapshot(5)
  expect(revokedSnapshot.settingsByPlugin).toEqual({})
  expect(revokedSnapshot.prefs.pluginSettings).toEqual({})
  await expect(h.service.savePreference(5, {
    sourceKey: h.key("cfg").sourceKey, change: { kind: "setting", pluginId: "example", id: "language", value: "zh" },
  })).rejects.toThrow()
  await expect(h.request(b, "settings.write", { id: "language", value: "zh" })).rejects.toThrow()
})

it("rejects an opening view when the route goes away and returns during the document read", async () => {
  const h = host()
  let resume!: () => void, started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  const delayed = new Promise<void>(resolve => { resume = resolve })
  const original = h.bytes.getMockImplementation()!
  h.bytes.mockImplementationOnce(async () => { started(); await delayed; return original() })
  const pending = h.open("record")
  await ready
  h.service.setSessionRoute(5, {sessionId:null})
  h.service.setSessionRoute(5, {sessionId:"chat"})
  resume()
  await expect(pending).rejects.toThrow()
  await expect(h.open("record")).resolves.toBeTypeOf("string")
})
it("cancels an actual pending detail on route exit and denies its later response", async () => {
  const h = host(), id = await h.open("record")
  let resume!: () => void, started!: (signal:AbortSignal) => void
  const ready = new Promise<AbortSignal>(resolve => { started = resolve })
  const delayed = new Promise<void>(resolve => { resume = resolve })
  h.detail.mockImplementationOnce(async (_session,_message,_part,signal) => {
    started(signal); await delayed; return sessionToolPart(h.state.primary, "m2", "tool")
  })
  const pending = h.request(id, "session.readTool", {messageId:"m2",partId:"tool"})
  const signal = await ready
  expect(signal.aborted).toBe(false)
  h.service.setSessionRoute(5,{sessionId:null})
  expect(signal.aborted).toBe(true)
  resume()
  await expect(pending).rejects.toThrow()
})
