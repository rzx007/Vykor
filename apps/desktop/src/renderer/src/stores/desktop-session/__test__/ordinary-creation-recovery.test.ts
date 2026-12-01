// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { businessDataFixture } from "@renderer/lib/__test__/business-data-fixture"
import { decodeComposerRecovery } from "../composer-recovery"
import { sidebarQuery } from "../sidebar-query"
import { emptySessionView, resetDesktopSessionStore, sidebarFixture } from "../store-test-fixtures"
import { attachDesktopSessionEvents, useDesktopSessionStore } from "../store"

const sessionID = "ordinary-11111111-1111-4111-8111-111111111111"
const inputID = "ordinary-22222222-2222-4222-8222-222222222222"
const creation = { libraryID: "fixture-library", sessionID, model: "test-model", location: "current" }
const recovery = { version: 1, drafts: {}, submissions: [{
  id: inputID, sessionId: sessionID, libraryID: creation.libraryID, creation,
  items: [{ type: "text", text: "original prompt" }], attachments: [], createdAt: 1, placement: "transcript",
}] }

beforeEach(() => resetDesktopSessionStore())
let detach: (() => void) | undefined
afterEach(() => {
  detach?.()
  detach = undefined
  sidebarQuery.disconnect("test finished")
  vi.unstubAllGlobals()
})

it.each([
  ["created", "admitted"], ["created", "not_admitted"], ["created", "forbidden"],
  ["preparing", "admitted"], ["not_created", "admitted"],
])(
  "reconciles a saved creation after writes are disabled (%s / %s)", async (status, promptStatus) => {
    const calls: string[] = []
    const scoped = sidebarFixture(undefined, () => emptySessionView(sessionID))
    const readFetch = globalThis.fetch
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname
      if (path === "/capabilities") {
        const base = await (await readFetch(url, init)).json()
        return Response.json({ ...base, features: { ...base.features, ordinarySessionPrompt: 1, ordinarySessionCreate: 1 } })
      }
      if (path === "/session-sidebar/write-access") return Response.json({
        libraryID: creation.libraryID,
        operations: promptStatus === "forbidden" ? ["create.reconcile"] : ["create.reconcile", "prompt.reconcile"],
      })
      if (path === `/sessions/${sessionID}/creation/reconcile`) {
        calls.push("creation.reconcile")
        expect(JSON.parse(String(init?.body))).toEqual({
          libraryID: "fixture-library", model: "test-model", location: "current", id: sessionID,
        })
        return Response.json(status === "created"
          ? { status, session: emptySessionView(sessionID).session } : { status })
      }
      if (path === `/sessions/${sessionID}/prompts/${inputID}/reconcile`) {
        calls.push("prompt.reconcile")
        if (promptStatus === "forbidden") return Response.json({ error: "prompt reconciliation not authorized" }, { status: 403 })
        return Response.json({ status: promptStatus, inputID, sessionID, runID: "original-run" })
      }
      if (init?.method === "POST") {
        calls.push("unexpected-write")
        throw new Error("writes disabled")
      }
      return readFetch(url, init)
    })
    vi.stubGlobal("window", { desktop: {
      businessData: businessDataFixture,
      sessions: scoped,
    } })
    sidebarQuery.connect(await scoped.readAccess())
    detach = attachDesktopSessionEvents()
    await businessDataFixture.write({ kind: "composer" }, recovery, null)
    useDesktopSessionStore.setState({
      ...decodeComposerRecovery(recovery), workspaceMode: "outside_project", selectedModel: "test-model",
    })

    const result = useDesktopSessionStore.getState().startSession("original prompt", { resumeCreationSessionId: sessionID })
    if (status === "created") {
      if (promptStatus === "admitted") expect(await result).toBe(sessionID)
      else await expect(result).rejects.toThrow(promptStatus === "forbidden"
        ? "发送结果仍待核对" : "当前连接未开放普通会话发送")
      expect(useDesktopSessionStore.getState().activeSessionId).toBe(sessionID)
      expect(calls).toEqual(["creation.reconcile", "prompt.reconcile"])
    } else {
      await expect(result).rejects.toThrow("当前连接未开放普通会话创建")
      expect(calls).toEqual(["creation.reconcile"])
      expect(useDesktopSessionStore.getState().sessionRuntimes[sessionID]?.pendingPromptSubmissions[inputID])
        .toMatchObject({ creation, phase: "failed" })
    }
  },
)
