import { sendOrdinaryFixtureMessage, stubOrdinaryPromptWindow } from "./store-test-fixtures"
import { businessDataFixture } from "@renderer/lib/__test__/business-data-fixture"
import type { SendDesktopPromptInput } from "@shared/session-types"
import { afterEach, expect, it, vi } from "vitest"
import { pluginAppModelContexts } from "@renderer/components/desktop/shell/plugin-apps/plugin-app-model-context"
import { ordinarySessionView as emptySessionView, resetDesktopSessionStore } from "./store-test-fixtures"
import { useDesktopSessionStore } from "./store"
import { composerDocument } from "./composer-document"
afterEach(() => {
  vi.unstubAllGlobals()
  for (const entry of pluginAppModelContexts.snapshot()) pluginAppModelContexts.remove(entry.id)
})
it("keeps draft and visible selection on rejected source; removing it restores ordinary send", async () => {
  resetDesktopSessionStore()
  const view = emptySessionView("session")
  useDesktopSessionStore.setState({ activeSessionId: "session", sessionView: view })
  const draft = composerDocument([{ type: "text", text: "already typed" }])
  pluginAppModelContexts.put({
    id: "selection",
    source: { sessionId: "session", appId: "app" },
    pluginId: "example",
    text: "selected",
    data: null,
  })
  const preparePromptContexts = vi.fn(async () => {
    throw new Error("plugin_app_context_expired")
  })
  const sendPrompt = vi.fn<(input: SendDesktopPromptInput) => Promise<void>>(async () => undefined)
  stubOrdinaryPromptWindow({ desktop: { businessData: businessDataFixture, sessions: { sendPrompt }, pluginApps: { preparePromptContexts } } })
  await expect(
    sendOrdinaryFixtureMessage("already typed", { document: draft })
  ).rejects.toThrow("context_expired")
  expect(draft.items).toEqual([{ type: "text", text: "already typed" }])
  expect(pluginAppModelContexts.forSession("session")).toHaveLength(1)
  expect(preparePromptContexts).toHaveBeenCalledExactlyOnceWith({ sessionID: "session", libraryID: "fixture-library", inputID: expect.any(String), contextIDs: ["selection"] })
  expect(sendPrompt).not.toHaveBeenCalled()
  pluginAppModelContexts.remove("selection")
  sendPrompt.mockImplementation(async () => undefined)
  await sendOrdinaryFixtureMessage("already typed", { document: draft })
  expect(sendPrompt).toHaveBeenCalledOnce()
  expect(sendPrompt.mock.calls[0]?.[0]).not.toHaveProperty("pluginAppContextIds")
})
