import { CURRENT_PROTOCOL_VERSION, VykorClient } from "@rzx/client"
import { beforeEach, expect, it, vi } from "vitest"
import { IpcChannels } from "../../../../shared/ipc-channels"
import { scheduleIpcContribution } from "../ipc"

const { client, refresh, onInvalidated } = vi.hoisted(() => ({
  client: vi.fn(), refresh: vi.fn(), onInvalidated: vi.fn(),
}))
vi.mock("../../session/session-service", () => ({
  desktopSessionService: { agentClient: client, refreshAgentClient: refresh, onDaemonInvalidated: onInvalidated },
}))

beforeEach(() => {
  vi.resetAllMocks()
  onInvalidated.mockReturnValue(() => {})
})

const handler = scheduleIpcContribution.register({} as never)
  .find((entry) => entry.channel === IpcChannels.scheduleStatus)!.handler

function daemon(baseUrl: string, respond: (request: Request) => Response | Promise<Response>) {
  return new VykorClient({
    baseUrl, token: "management",
    fetch: async (url, init) => {
      const request = new Request(url, init)
      if (new URL(request.url).pathname === "/capabilities") return Response.json({
        serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {},
      })
      expect(request.headers.get("authorization")).toBe("Bearer management")
      return respond(request)
    },
  })
}

it("reconnects and retries the schedule status read after losing the daemon", async () => {
  const status = { running: true, tasks: 1, active: 1, paused: 0, executing: 0, unread: 0 }
  const requests: Array<[string, string, string]> = []
  const observe = (response: () => Response) => (request: Request) => {
    const { pathname, host } = new URL(request.url)
    requests.push([host, request.method, pathname])
    return response()
  }
  client.mockResolvedValue(daemon("http://old-daemon.test", observe(() => { throw new TypeError("fetch failed") })))
  refresh.mockResolvedValue(daemon("http://daemon.test", observe(() => Response.json(status))))

  await expect(handler({} as never)).resolves.toEqual(status)
  expect(refresh).toHaveBeenCalledOnce()
  expect(requests).toEqual([
    ["old-daemon.test", "GET", "/schedules/status"],
    ["daemon.test", "GET", "/schedules/status"],
  ])
})

it("shares one reconnect for status and list reads from the same failing connection", async () => {
  const list = scheduleIpcContribution.register({} as never)
    .find((entry) => entry.channel === IpcChannels.scheduleList)!.handler
  client.mockResolvedValue(daemon("http://old-daemon.test", () => { throw new Error("ECONNRESET") }))
  refresh.mockResolvedValue(daemon("http://daemon.test", () => Response.json({ tasks: [] })))

  await expect(Promise.all([handler({} as never), list({} as never)])).resolves.toEqual([{ tasks: [] }, []])
  expect(refresh).toHaveBeenCalledOnce()
})

it("discards an old library response when its desktop connection is invalidated", async () => {
  const started = Promise.withResolvers<void>()
  const response = Promise.withResolvers<Response>()
  client.mockResolvedValue(daemon("http://old-daemon.test", () => {
    started.resolve()
    return response.promise
  }))
  const pending = handler({} as never)
  await started.promise
  onInvalidated.mock.calls[0]![0]()
  response.resolve(Response.json({ tasks: 99 }))
  await expect(pending).rejects.toThrow("后台连接已变化")
  expect(refresh).not.toHaveBeenCalled()
})
