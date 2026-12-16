import { EventEmitter } from "node:events"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { VykorClient } from "@rzx/client"
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER, type SessionAccessGrant } from "@vykor/protocol"
import { SessionSubscriptionService } from "@main/features/session/session-subscription-service"
import { observeSession } from "@renderer/stores/desktop-session/session-observation"
import type { SidebarConnection } from "@renderer/stores/desktop-session/sidebar-query"
import { readImageSource, type ConversationImageAccess } from "@renderer/components/desktop/image-viewer/image-source"
import { VykorHttpServer } from "../../../packages/server/src/http/server"

const png = readFileSync(new URL("../../../packages/domain-contracts/src/attachments/__test__/fixtures/solid-1x1.png", import.meta.url))

it.each(["live deletion", "disconnect then delete", "disconnect then recover"] as const)(
  "updates session and image access after %s through the real daemon",
  async scenario => {
    const root = mkdtempSync(join(tmpdir(), "vykor-delete-reconnect-"))
    const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token: "instance", logger: () => {} })
    const subscriptions = new SessionSubscriptionService()
    const lifetime = new AbortController()
    const dropped = new AbortController()
    const allowReconnect = Promise.withResolvers<void>()
    const owner = Object.assign(new EventEmitter(), { id: 77, isDestroyed: () => false })
    const requests: string[] = []
    let observation: Promise<void> | undefined
    let disconnected = false
    try {
      const { url } = await server.listen()
      const project = await server.application.projects.inspect(root)
      const session = server.store.sessions.create({ id: "open", projectId: project.id, cwd: root, model: "test" })
      server.store.sessions.create({ id: "background", projectId: project.id, cwd: root, model: "test" })
      const message = server.store.conversations.createMessage({ sessionId: session.id, role: "assistant" })
      const path = join(root, "image.png")
      writeFileSync(path, png)
      const part = server.store.conversations.upsertMessagePart({
        id: "image", sessionId: session.id, messageId: message.id, type: "tool", toolName: "Read",
        status: "completed", isError: false,
        output: { content: [{ type: "image", source: { type: "file", path, mediaType: "image/png" } }] },
      })
      const grant = await fetch(url + "/session-access", {
        method: "POST", headers: { authorization: "Bearer instance", "content-type": "application/json",
          [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION) },
        body: JSON.stringify({ projectIds: [project.id] }),
      })
      expect(grant.status).toBe(201)
      const { token } = await grant.json() as SessionAccessGrant
      const scoped = new VykorClient({ baseUrl: url, token, fetch: async (input, init) => {
        const target = new URL(String(input))
        requests.push(target.pathname + target.search)
        if (disconnected) await allowReconnect.promise
        if (target.pathname === "/events/stream" && !disconnected) {
          const signal = AbortSignal.any([dropped.signal, ...(init?.signal ? [init.signal] : [])])
          return fetch(input, { ...init, signal })
        }
        return fetch(input, init)
      } })
      const connection = {
        signal: lifetime.signal,
        observe: (id: string, signal: AbortSignal) => scoped.session.subscribe({ sessionID: id, signal }),
        readPartImage: (ids: Parameters<typeof scoped.session.messagePartImage>[0], signal: AbortSignal) =>
          scoped.session.messagePartImage(ids, { signal }),
      } as SidebarConnection
      const observed = vi.fn<Parameters<typeof observeSession>[2]>()
      const failed = vi.fn()
      observation = observeSession(connection, session.id, observed, failed, lifetime.signal)
      await subscriptions.openSession(scoped, owner as never, session.id)
      await vi.waitFor(() => expect(server.application.events.subscriberCount).toBe(2))
      const oldToken = subscriptions.bindings.getOwnerSessionToken(owner.id, session.id)!
      const read = observed.mock.calls.at(-1)![1]!
      const access: ConversationImageAccess = {
        id: "old-image-scope", sessionRead: read, isCurrent: () => !read.signal.aborted,
        subscribe: () => () => undefined,
      }
      const source = { kind: "tool-read" as const, sessionId: session.id, messageId: message.id, partId: part.id, access }
      expect(Buffer.from((await readImageSource(source)).bytes)).toEqual(png)

      if (scenario !== "live deletion") {
        disconnected = true
        dropped.abort(new TypeError("event connection dropped"))
        await vi.waitFor(() => {
          expect(oldToken.aborted && read.signal.aborted).toBe(true)
          expect(server.application.events.subscriberCount).toBe(0)
        })
      }
      if (scenario !== "disconnect then recover") {
        const admin = new VykorClient({ baseUrl: url, token: "instance" })
        await admin.sessions.delete(session.id)
      }
      allowReconnect.resolve()

      await vi.waitFor(() => expect(oldToken.aborted && read.signal.aborted).toBe(true))
      const imageRequests = () => requests.filter(path => path.endsWith("/image")).length
      const beforeRetry = imageRequests()
      await expect(readImageSource(source)).rejects.toBeDefined()
      expect(imageRequests()).toBe(beforeRetry)
      if (scenario === "disconnect then recover") {
        await vi.waitFor(() => {
          const renewed = subscriptions.bindings.getOwnerSessionToken(owner.id, session.id)
          expect(renewed).toBeDefined()
          expect(renewed).not.toBe(oldToken)
          expect(observed.mock.calls.at(-1)?.[1]?.signal.aborted).toBe(false)
        })
        const restored = observed.mock.calls.at(-1)![1]!
        expect(Buffer.from((await readImageSource({ ...source, access: {
          ...access, sessionRead: restored, isCurrent: () => !restored.signal.aborted,
        } })).bytes)).toEqual(png)
      } else {
        await vi.waitFor(() => {
          expect(subscriptions.hasPrimary(owner.id, session.id)).toBe(false)
          expect(server.application.events.subscriberCount).toBe(0)
        })
        await expect(scoped.session.messagePartImage({ sessionID: session.id, messageID: message.id, partID: part.id }))
          .rejects.toMatchObject({ status: 403 })
      }
      expect(requests.some(path => path.split("?", 1)[0] === "/events")).toBe(false)
      expect(requests.some(path => path.includes("/sessions/background"))).toBe(false)
      if (scenario !== "live deletion")
        expect(requests.filter(path => path.startsWith("/sessions/open/state")).length).toBeGreaterThan(2)
    } finally {
      allowReconnect.resolve()
      lifetime.abort()
      subscriptions.clearAll()
      await observation
      await server.close()
      rmSync(root, { recursive: true, force: true })
    }
  }
)
