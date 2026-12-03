import { CURRENT_PROTOCOL_VERSION, VykorClient } from "@rzx/client"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { desktopDefaultsSnapshot, readProviderDefaults, saveDefaultModelOnce } from "../provider-defaults-service"
import type { UpdateProviderDefaultModelInput } from "@rzx/client"

const listModels = vi.fn()
const selection = { provider: "gateway", model: "model-1" }
const model = {
  id: selection.model,
  label: "Model",
  provider: "Gateway",
  providerName: selection.provider,
  reasoningEfforts: ["low", "high"],
  contextWindow: 10_000,
}
const patch = vi.fn<(value: Record<string, unknown>) => void>()
type ConnectionResponse = (request: Request) => Response | Promise<Response>
const connection = vi.fn<ConnectionResponse>()
const defaultModel = vi.fn<ConnectionResponse>()
const legacyRead = vi.fn()
let settings: Record<string, unknown>

const managedDefaults = {
  ...selection,
  models: [model],
  effort: "low",
  disabled: false,
  revision: "daemon-revision",
}

function clientFor(baseUrl: string, connectionResponse: ConnectionResponse): VykorClient {
  return new VykorClient({
    baseUrl,
    token: "fixture-token",
    fetch: async (url, init) => {
      const request = new Request(url, init)
      switch (new URL(request.url).pathname) {
        case "/capabilities":
          return Response.json({
            serverVersion: "test",
            protocol: { version: CURRENT_PROTOCOL_VERSION },
            features: {},
          })
        case "/settings":
          if (request.method === "PATCH") patch(await request.json())
          else legacyRead()
          return Response.json({ settings })
        case "/providers/default-model":
          expect(request.headers.get("authorization")).toBe("Bearer fixture-token")
          return defaultModel(request)
        case "/models":
          return Response.json({ providers: await listModels() })
        case "/providers/connection-test":
          expect(request.headers.get("authorization")).toBe("Bearer fixture-token")
          return connectionResponse(request)
        default:
          throw new Error(`Unexpected daemon request ${request.url}`)
      }
    },
  })
}

const options = { signal: new AbortController().signal }
let client: VykorClient
const snapshot = () => readProviderDefaults(client.providers, options)
const testConnection = (input: typeof selection) => client.providers.testConnection(input, options)
async function update(input: UpdateProviderDefaultModelInput) {
  const saved = await saveDefaultModelOnce(client.providers, input, { ...options, selection })
  return desktopDefaultsSnapshot(saved, await client.providers.listVerifiedConnections(options))
}

beforeEach(() => {
  settings = { ...selection, effort: "low" }
  patch.mockReset().mockImplementation((value) => {
    settings = { ...settings, ...value }
  })
  connection.mockReset().mockImplementation(() => Response.json({ verified: {} }))
  defaultModel.mockReset().mockImplementation(() => Response.json(managedDefaults))
  legacyRead.mockClear()
  listModels
    .mockReset()
    .mockResolvedValue([{ name: "gateway", displayName: "Gateway", models: [model] }])
  client = clientFor("http://daemon.test", connection)
})

describe("provider defaults", () => {
  it("reads and saves effort with the daemon's revision and returned selection", async () => {
    const input = { effort: "high", expectedRevision: managedDefaults.revision }
    const saved = { ...managedDefaults, effort: "high", revision: "saved-by-daemon" }
    defaultModel.mockImplementationOnce(() => Response.json(managedDefaults))
    defaultModel.mockImplementationOnce(async (request) => {
      expect(request.method).toBe("PATCH")
      expect(await request.json()).toEqual(input)
      return Response.json(saved)
    })

    await expect(snapshot()).resolves.toMatchObject(managedDefaults)
    await expect(update(input)).resolves.toMatchObject({
      ...saved,
      fastModeAvailable: false,
    })
    expect(defaultModel.mock.calls.map(([request]) => request.method)).toEqual(["GET", "PATCH"])
    expect(legacyRead).not.toHaveBeenCalled()
    expect(patch).not.toHaveBeenCalled()
    expect(listModels).not.toHaveBeenCalled()
  })

  it("returns a daemon conflict and leaves retry to the caller", async () => {
    defaultModel.mockImplementation(() =>
      Response.json({ error: "默认模型设置已变化。" }, { status: 409 })
    )
    await expect(
      update({ effort: null, expectedRevision: "old" })
    ).rejects.toThrow("已变化")
    expect(defaultModel).toHaveBeenCalledOnce()
    expect(patch).not.toHaveBeenCalled()
    expect(legacyRead).not.toHaveBeenCalled()
  })

  it("checks a lost save against the original daemon without another write", async () => {
    const saved = { ...managedDefaults, effort: "high", revision: "saved-by-daemon" }
    defaultModel.mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockImplementationOnce(() => Response.json(saved))

    await expect(update({
      effort: "high", expectedRevision: managedDefaults.revision,
    })).resolves.toMatchObject(saved)
    expect(defaultModel.mock.calls.map(([request]) => request.method)).toEqual(["PATCH", "GET"])
  })

  it.each([
    { model: "different-model" },
    { provider: "different-provider" },
    { disabled: true, model: null, provider: null },
  ])("leaves a lost effort-only update unresolved when the selected default changes: %j", async change => {
    const input = { effort: "high", expectedRevision: managedDefaults.revision }
    defaultModel.mockImplementationOnce(async request => {
      expect(await request.json()).toEqual(input)
      throw new TypeError("write response lost")
    }).mockImplementationOnce(() => Response.json({
      ...managedDefaults, ...change, effort: "high", revision: "concurrent-change",
    }))

    await expect(update(input)).rejects.toThrow("默认模型变更结果待核对")
    expect(defaultModel.mock.calls.map(([request]) => request.method)).toEqual(["PATCH", "GET"])
  })

  it("uses the connected SDK and reads the current daemon's badges", async () => {
    const result = { status: "verified", checkedAt: 100, detail: "Verified by daemon" }
    const verified = { gateway: { model: selection.model, checkedAt: result.checkedAt } }
    connection.mockImplementation(async (request) => {
      if (request.method === "GET") return Response.json({ verified })
      expect(request.method).toBe("POST")
      expect(await request.json()).toEqual(selection)
      return Response.json(result)
    })

    await expect(testConnection(selection)).resolves.toEqual(result)
    expect(listModels).not.toHaveBeenCalled()
    await expect(snapshot()).resolves.toMatchObject({ verified })
    expect(connection.mock.calls.map(([request]) => request.method)).toEqual(["POST", "GET"])

    const nextConnection = vi.fn<ConnectionResponse>(() => Response.json({ verified: {} }))
    client = clientFor("http://other-daemon.test", nextConnection)
    await expect(snapshot()).resolves.toHaveProperty("verified", {})
    expect(nextConnection).toHaveBeenCalledOnce()
    expect(connection).toHaveBeenCalledTimes(2)
  })

  it.each([404, 501])(
    "returns current daemon errors without fallback on HTTP %i",
    async (status) => {
      connection.mockImplementation(() => Response.json({ error: "Unavailable" }, { status }))
      defaultModel.mockImplementation(() => Response.json({ error: "Unavailable" }, { status }))

      await expect(snapshot()).rejects.toThrow("Unavailable")
      await expect(testConnection(selection)).rejects.toThrow("Unavailable")
      await expect(
        update({
          effort: "high",
          expectedRevision: "old-daemon",
        })
      ).rejects.toThrow("Unavailable")
      expect(connection.mock.calls.map(([request]) => request.method)).toEqual(["GET", "POST"])
      expect(defaultModel.mock.calls.map(([request]) => request.method)).toEqual(["GET", "PATCH"])
      expect(legacyRead).not.toHaveBeenCalled()
      expect(patch).not.toHaveBeenCalled()
    }
  )

  it("returns the daemon's connection failures and propagates route errors", async () => {
    const failed = {
      status: "failed",
      category: "authentication",
      checkedAt: 100,
      detail: "Invalid key",
    }
    connection.mockImplementationOnce(() => Response.json(failed))
    await expect(testConnection(selection)).resolves.toEqual(failed)

    connection.mockImplementationOnce(() =>
      Response.json({ error: "请选择可用模型。" }, { status: 400 })
    )
    await expect(testConnection(selection)).rejects.toThrow(
      "请选择可用模型。"
    )

    connection.mockImplementationOnce(() =>
      Response.json({ error: "Unauthorized" }, { status: 401 })
    )
    await expect(snapshot()).rejects.toThrow("Unauthorized")

    defaultModel.mockImplementationOnce(() =>
      Response.json({ error: "Unauthorized" }, { status: 401 })
    )
    await expect(snapshot()).rejects.toThrow("Unauthorized")
    expect(legacyRead).not.toHaveBeenCalled()
  })

  it("returns no effective default when new model tasks are explicitly disabled", async () => {
    defaultModel.mockImplementation(() =>
      Response.json({ ...managedDefaults, disabled: true, model: null, provider: null })
    )
    expect(await snapshot()).toMatchObject({
      disabled: true,
      provider: null,
      model: null,
    })
  })
})
