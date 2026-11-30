import { expect, it, vi } from "vitest"

vi.mock("electron", () => ({ app: { getPath: () => "C:\\Documents" } }))

import { SessionOperations } from "./session-operations"

it("retains temporary storage when forking through the desktop service", async () => {
  const fork = vi.fn(async (_id: string, input: Record<string, unknown>) => ({
    id: "side", parentId: "main", cwd: "D:\\repo", title: "Side", model: "m", status: "idle",
    metadata: {}, createdAt: 1, updatedAt: 1, ...input,
  }))
  const result = await new SessionOperations().forkSession({ sessions: { fork } } as never, {
    sessionId: "main", storage: "memory", copyHistory: false,
  })
  expect(fork).toHaveBeenCalledWith("main", { storage: "memory", copyHistory: false })
  expect(result.storage).toBe("memory")
})

it("marks a new session as following the default effort only when effort is not selected", async () => {
  const create = vi.fn(async (input: Record<string, any>) => ({
    ...input,
    id: "new-session",
    title: "",
    status: "idle",
    createdAt: 1,
    updatedAt: 1,
  }))
  const client = {
    runtime: { getDefaults: vi.fn(async () => ({ modelDisabled: false, approvalMode: "ask", workMode: "execute", showReasoning: false })), listModels: async () => [{
      name: "provider-a",
      models: [{ id: "model-a", providerName: "provider-a" }],
    }] },
    sessions: { create },
  }
  const operations = new SessionOperations()
  const base = {
    projectId: "project-a", cwd: "D:\\repo",
    model: "model-a", provider: "provider-a",
  }
  await operations.createSession(client as never, base)
  expect(create.mock.calls[0]![0].metadata.runtimeDefaultFields).toEqual([
    "effort", "maxTurns", "systemPrompt",
  ])
  await operations.createSession(client as never, { ...base, effort: "high" })
  expect(create.mock.calls[1]![0].metadata.runtimeDefaultFields).toEqual([
    "maxTurns", "systemPrompt",
  ])
})
