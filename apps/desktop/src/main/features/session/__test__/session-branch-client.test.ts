import { CURRENT_PROTOCOL_VERSION, VykorClient } from "@rzx/client"
import { expect, it, vi } from "vitest"
import { DaemonConnectionService } from "../daemon-connection-service"
import { DesktopSessionService } from "../session-service"

vi.mock("electron", () => ({
  app: { getPath: () => process.cwd() },
  BrowserWindow: { getAllWindows: () => [] },
}))
vi.mock("../../browser/browser-agent-service", () => ({ browserAgentService: {} }))
vi.mock("../../settings/git-settings-storage", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../settings/git-settings-storage")>(),
  getGitPreferences: () => ({ branchPrefix: "task/" }),
}))

function daemon(id: string, request: (req: Request) => Promise<Response>) {
  return new VykorClient({
    baseUrl: `http://${id}.test`,
    fetch: async (url, init) => {
      const req = new Request(url, init)
      if (new URL(req.url).pathname === "/capabilities")
        return Response.json({ serverVersion: "test", protocol: { version: CURRENT_PROTOCOL_VERSION }, features: {} })
      return request(req)
    },
  })
}

it("keeps two concurrent branch operations on their original daemon and path", async () => {
  const connection = new DaemonConnectionService()
  const first = Promise.withResolvers<Response>()
  const dispatched = Promise.withResolvers<void>()
  const path = "/remote/repo"
  const branchResponse = (id: string, branch: string) => Response.json({
    project: { id, path, available: true }, git: true, branch, branches: [branch],
  })
  const checkout = vi.fn(async (req: Request) => {
    expect(new URL(req.url).pathname).toBe("/projects/branches/checkout")
    expect(await req.json()).toEqual({ path, branch: "main" })
    dispatched.resolve()
    return first.promise
  })
  const create = vi.fn(async (req: Request) => {
    expect(new URL(req.url).pathname).toBe("/projects/branches/create")
    expect(await req.json()).toEqual({ path, branch: "task/feature" })
    return branchResponse("second", "task/feature")
  })
  vi.spyOn(connection, "getClient")
    .mockResolvedValueOnce(daemon("first", checkout))
    .mockResolvedValueOnce(daemon("second", create))
  const service = new DesktopSessionService(connection)
  const pending = service.checkoutProjectBranch({ path, branch: "main" })
  await dispatched.promise
  await expect(service.createProjectBranch({ path, branch: "feature" }))
    .resolves.toMatchObject({ project: { id: "second" }, branch: "task/feature" })
  first.resolve(branchResponse("first", "main"))
  await expect(pending).resolves.toMatchObject({ project: { id: "first" }, branch: "main" })
  expect(checkout).toHaveBeenCalledOnce()
  expect(create).toHaveBeenCalledOnce()
})

it("marks a lost branch response unresolved without resending the write", async () => {
  const connection = new DaemonConnectionService()
  const write = vi.fn(async () => { throw new TypeError("fetch failed") })
  vi.spyOn(connection, "getClient").mockResolvedValue(daemon("old", write))
  const service = new DesktopSessionService(connection)
  await expect(service.createProjectBranch({ path: "/remote/repo", branch: "feature" }))
    .rejects.toThrow("暂未确认分支操作结果")
  expect(write).toHaveBeenCalledOnce()
})
