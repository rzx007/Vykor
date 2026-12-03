// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"

let connection: { readAccessId: string; signal: AbortSignal; library(): Promise<string>; platform: object }
vi.mock("@renderer/stores/desktop-session/sidebar-query", () => ({ useSidebarConnection: () => connection }))
import { useTerminalAccess } from "../terminal-access"

const input = { scope: { kind: "project", projectId: "project" }, runtime: "environment", rows: 24, cols: 80 } as const

afterEach(() => vi.unstubAllGlobals())

it("passes the creating window's connection and library to the native terminal entry", async () => {
  const create = vi.fn(async () => ({ id: "created" }))
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal("desktop", { terminal: { create } })
  const document = new AbortController()
  connection = {
    readAccessId: "original", signal: document.signal, library: async () => "library", platform: {},
  }
  let launch: ReturnType<typeof useTerminalAccess>
  function Terminal() {
    launch = useTerminalAccess()
    return null
  }
  const root = createRoot(window.document.createElement("div"))
  try {
    await act(async () => { root.render(<Terminal />) })
    await expect(launch!.create(input)).resolves.toEqual({ id: "created" })
    expect(create).toHaveBeenCalledExactlyOnceWith(input, "library", "original")

    connection.library = async () => {
      document.abort(new Error("window connection replaced"))
      return "library"
    }
    await expect(launch!.create(input)).rejects.toThrow("window connection replaced")
    expect(create).toHaveBeenCalledTimes(1)
  } finally {
    await act(async () => { root.unmount() })
  }
})
