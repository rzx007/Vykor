import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { VykorClient } from "@rzx/client"
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from "@vykor/protocol"
import { VykorHttpServer } from "../../../packages/server/src/http/server"
import { handleNotificationActivation, initializeNotificationActions, notificationInteractionOptions } from "../../../apps/desktop/src/main/features/tray/notification-actions"

const state = vi.hoisted(() => ({ preferences: {} as Record<string, unknown>, shown: [] as Record<string, unknown>[] }))
vi.mock("electron", () => ({ Notification: class {
  static handleActivation() {}
  constructor(private options: Record<string, unknown>) {}
  show() { state.shown.push(this.options) }
} }))
vi.mock("../../../apps/desktop/src/main/features/settings/desktop-preferences", () => ({
  getDesktopPreferences: () => state.preferences,
  patchDesktopPreferences: (patch: Record<string, unknown>) => Object.assign(state.preferences, patch),
}))

it("reconciles a lost native notification reply through the real scoped SDK without a second submission", async () => {
  state.preferences = {}
  state.shown = []
  const root = mkdtempSync(join(tmpdir(), "vykor-notification-access-"))
  const server = new VykorHttpServer({ storePath: join(root, "sessions.db"), token: "instance", logger: () => {} })
  const lifetime = new AbortController()
  try {
    const { url } = await server.listen()
    const project = await server.application.projects.inspect(root)
    const session = server.application.commands.createSession({ cwd: root, projectId: project.id, model: "test" })
    const grant = await server.app.request("/session-access", { method: "POST", headers: {
      authorization: "Bearer instance", [PROTOCOL_VERSION_HEADER]: String(CURRENT_PROTOCOL_VERSION),
    }, body: JSON.stringify({ projectIds: [project.id], operations: ["prompt", "prompt.reconcile"] }) })
    expect(grant.status).toBe(201)
    const { token } = await grant.json() as { token: string }
    let submissions = 0
    const client = new VykorClient({ baseUrl: url, token, fetch: async (input, init) => {
      const response = await fetch(input, init)
      if (init?.method === "POST" && new URL(String(input)).pathname === `/sessions/${session.id}/prompts`) {
        submissions++
        expect(response.status, await response.clone().text()).toBe(202)
        throw new TypeError("connection lost after the daemon accepted the reply")
      }
      return response
    } })
    const libraryID = await client.session.library()
    initializeNotificationActions(async () => client, () => undefined)
    const createNotification = () => {
      const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32")
      try {
        return notificationInteractionOptions({ title: "Vykor", body: "完成", sessionId: session.id,
          libraryID, source: "scoped-session" }, "完成", { client, libraryID, signal: lifetime.signal })!
      } finally {
        platform.mockRestore()
      }
    }
    const native = await createNotification()
    const activate = (reply: string) => handleNotificationActivation({ type: "reply",
      arguments: `tag=${native.id}`, reply })
    await activate("继续处理")
    expect(submissions).toBe(1)
    expect(state.shown.at(-1)?.body).toContain("回复结果尚未确认")
    // Editing an uncertain request must not replace its ID and bypass reconciliation.
    await activate("另一项操作")
    expect(submissions).toBe(1)
    await activate("继续处理")
    expect(submissions).toBe(1)
    expect(state.shown.at(-1)?.body).toBe("回复已发送。")
    const snapshot = await client.sessions.getState(session.id)
    expect(snapshot.inputs).toHaveLength(1)
    expect(snapshot.inputs[0]?.items).toEqual([{ type: "text", text: "继续处理" }])
    const later = await createNotification()
    lifetime.abort()
    await handleNotificationActivation({ type: "reply", arguments: `tag=${later.id}`, reply: "授权已撤销" })
    expect(submissions).toBe(1)
  } finally {
    lifetime.abort()
    await server.close()
    rmSync(root, { recursive: true, force: true })
    vi.restoreAllMocks()
  }
})
