import { CURRENT_PROTOCOL_VERSION, VykorClient } from "@rzx/client"
import { beforeEach, expect, it, vi } from "vitest"
import { IpcChannels } from "../../../../shared/ipc-channels"
import { scheduleIpcContribution } from "../ipc"

const { agentClient, refreshAgentClient } = vi.hoisted(() => ({
  agentClient: vi.fn(), refreshAgentClient: vi.fn(),
}))
vi.mock("../../session/session-service", () => ({
  desktopSessionService: { agentClient, refreshAgentClient, onDaemonInvalidated: () => () => {} },
}))

function connect(fetchRequest: (request: Request) => Promise<Response> | Response, libraryId = "original-library") {
  return new VykorClient({
    baseUrl: "http://daemon.test",
    fetch: async (url, init) => {
      const request = new Request(url, init)
      const { pathname } = new URL(request.url)
      if (pathname === "/capabilities") {
        return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {} })
      }
      if (pathname === "/session-sidebar/library") return Response.json({ id: libraryId })
      return fetchRequest(request)
    },
  })
}

const handlers = scheduleIpcContribution.register({} as never)
let sender: { id: number }
function invoke(channel: string, ...args: unknown[]) {
  return invokeFrom(sender, channel, ...args)
}
function invokeFrom(window: { id: number }, channel: string, ...args: unknown[]) {
  return handlers.find((handler) => handler.channel === channel)!.handler({ sender: window } as never, ...args)
}

beforeEach(() => {
  vi.resetAllMocks()
  sender = { id: 1 }
})

it("reconciles the original request on a new connection after losing the POST response", async () => {
  let original!: { requestId: string; libraryID: string }
  const first = vi.fn(async (request: Request) => {
    expect(request.method).toBe("POST")
    expect(new URL(request.url).pathname).toBe("/schedules/tasks/job%2F1/run")
    original = await request.json() as typeof original
    throw new Error("ECONNRESET")
  })
  agentClient.mockResolvedValue(connect(first))
  const result = await invoke(IpcChannels.scheduleRunNow, { taskId: "job/1" }) as {
    status: string; target: { taskId: string; recovery: string }
  }
  expect(result).toMatchObject({ status: "pending", target: { taskId: "job/1" } })
  expect(original).toMatchObject({ libraryID: "original-library", requestId: expect.any(String) })

  const anotherLibrary = vi.fn(async (request: Request) => {
    if (request.method === "POST") {
      expect(await request.json()).toMatchObject({ libraryID: "another-library" })
      return Response.json({ status: "accepted", runId: "another-library-run" })
    }
    expect(request.method).toBe("GET")
    expect(new URL(request.url).searchParams.get("libraryID")).toBe(original.libraryID)
    return Response.json({ code: "schedule_library_changed" }, { status: 409 })
  })
  agentClient.mockResolvedValue(connect(anotherLibrary, "another-library"))
  await expect(invoke(IpcChannels.scheduleReconcileRun, result.target)).resolves.toEqual({ status: "library_changed" })
  await expect(invoke(IpcChannels.schedulePendingRuns)).resolves.toEqual([])
  await expect(invoke(IpcChannels.scheduleRunNow, { taskId: "job/1" })).resolves.toEqual({ status: "accepted", runId: "another-library-run" })
  expect(anotherLibrary).toHaveBeenCalledTimes(2)

  const accepted = { status: "accepted", runId: "first" }
  const replacement = vi.fn((request: Request) => {
    expect(request.method).toBe("GET")
    const { pathname, searchParams } = new URL(request.url)
    expect(pathname).toBe(`/schedules/tasks/job%2F1/run-requests/${original.requestId}`)
    expect(searchParams.get("libraryID")).toBe(original.libraryID)
    return Response.json(accepted)
  })
  agentClient.mockResolvedValue(connect(replacement))
  await expect(invoke(IpcChannels.schedulePendingRuns)).resolves.toEqual([result.target])
  await expect(invoke(IpcChannels.scheduleReconcileRun, result.target)).resolves.toEqual(accepted)
  await expect(invoke(IpcChannels.schedulePendingRuns)).resolves.toEqual([])
  await expect(invoke(IpcChannels.scheduleRunNow, result.target)).resolves.toEqual(accepted)
  expect(first).toHaveBeenCalledOnce()
  expect(replacement).toHaveBeenCalledTimes(2)
  expect(refreshAgentClient).not.toHaveBeenCalled()
})

it("keeps an unresolved request for the same window without blocking a second window", async () => {
  const requests: Array<{ requestId: string; libraryID: string }> = []
  const firstResponse = Promise.withResolvers<Response>()
  const fetch = vi.fn(async (request: Request) => {
    expect(request.method).toBe("POST")
    requests.push(await request.json() as typeof requests[number])
    return requests.length === 1 ? firstResponse.promise : Response.json({ status: "accepted", runId: "second" })
  })
  const client = connect(fetch)
  const firstConnection = Promise.withResolvers<VykorClient>()
  agentClient.mockResolvedValue(client).mockReturnValueOnce(firstConnection.promise)
  const input = { taskId: "job" }
  const first = invoke(IpcChannels.scheduleRunNow, input)
  const remount = invoke(IpcChannels.schedulePendingRuns)
  firstConnection.resolve(client)
  await vi.waitFor(() => expect(requests).toHaveLength(1))

  const sameWindow = invoke(IpcChannels.scheduleRunNow, input)
  const otherWindow = { id: 2 }
  await expect(invokeFrom(otherWindow, IpcChannels.schedulePendingRuns)).resolves.toEqual([])
  await expect(invokeFrom(otherWindow, IpcChannels.scheduleRunNow, input)).resolves.toEqual({ status: "accepted", runId: "second" })
  firstResponse.reject(new Error("ECONNRESET"))
  const pending = await first as { status: "pending"; target: { taskId: string; recovery: string } }
  expect(pending).toMatchObject({ status: "pending", target: { taskId: "job" } })
  await expect(remount).resolves.toEqual([pending.target])
  await expect(sameWindow).resolves.toEqual(pending)
  await expect(invoke(IpcChannels.scheduleRunNow, input)).resolves.toEqual(pending)
  expect(requests).toEqual([
    { requestId: expect.any(String), libraryID: "original-library" },
    { requestId: expect.any(String), libraryID: "original-library" },
  ])
  expect(requests[0]?.requestId).not.toBe(requests[1]?.requestId)
})

it("keeps definite validation errors from the daemon", async () => {
  agentClient.mockResolvedValue(connect(() => Response.json({ error: "task not found" }, { status: 404 })))
  await expect(invoke(IpcChannels.scheduleRemove, "gone")).rejects.toThrow("task not found")
  expect(refreshAgentClient).not.toHaveBeenCalled()
})
