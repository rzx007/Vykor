// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
  DesktopMcpServer,
  DesktopMcpSnapshot,
} from "@shared/mcp-types"
import type { McpConfigOperationResult } from "@rzx/client"
import { McpManager, type McpManagerProps } from "../mcp-manager"

const renderer = vi.hoisted(() => ({ connection: undefined as unknown }))
vi.mock("@renderer/stores/desktop-session/sidebar-query", () => ({
  useSidebarConnection: () => renderer.connection,
}))

type FixtureOperation = McpConfigOperationResult & { snapshot: DesktopMcpSnapshot }

function server(overrides: Partial<DesktopMcpServer> = {}): DesktopMcpServer {
  return {
    name: "linear",
    enabled: true,
    transport: "http",
    summary: "https://mcp.linear.app/mcp",
    authMode: "oauth",
    authStatus: "not-logged-in",
    scopes: [],
    runtimeStatus: "connected",
    ...overrides,
  }
}

function snapshot(...servers: DesktopMcpServer[]): DesktopMcpSnapshot {
  return { servers }
}

function operation(
  next: DesktopMcpSnapshot,
  overrides: Partial<FixtureOperation> = {}
): FixtureOperation {
  return {
    persisted: true,
    credentialRemoved: false,
    runtimeFailures: [],
    snapshot: next,
    ...overrides,
  }
}

function installDesktop(
  overrides: {
    snapshot?: ReturnType<typeof vi.fn>
    getConfig?: ReturnType<typeof vi.fn>
    exportConfig?: ReturnType<typeof vi.fn>
    add?: ReturnType<typeof vi.fn>
    update?: ReturnType<typeof vi.fn>
    remove?: ReturnType<typeof vi.fn>
    setEnabled?: ReturnType<typeof vi.fn>
    login?: ReturnType<typeof vi.fn>
    loginStatus?: ReturnType<typeof vi.fn>
    cancelLogin?: ReturnType<typeof vi.fn>
    getLogin?: ReturnType<typeof vi.fn>
    openExternal?: ReturnType<typeof vi.fn>
    logout?: ReturnType<typeof vi.fn>
  } = {}
) {
  const desktop = {
    mcp: {
      snapshot: overrides.snapshot ?? vi.fn(async () => snapshot(server())),
      getConfig:
        overrides.getConfig ??
        vi.fn(async () => ({ type: "http", url: "https://mcp.linear.app/mcp" })),
      exportConfig: overrides.exportConfig ?? vi.fn(async () => ({ mcpServers: {} })),
      add: overrides.add ?? vi.fn(async () => operation(snapshot(server()))),
      update: overrides.update ?? vi.fn(async () => operation(snapshot(server()))),
      remove: overrides.remove ?? vi.fn(async () => operation(snapshot())),
      setEnabled: overrides.setEnabled ?? vi.fn(async () => operation(snapshot(server()))),
      login:
        overrides.login ??
        vi.fn(async () => ({
          loginId: "login-1",
          name: "linear",
          state: "completed",
          credentialCommitted: true,
          authorizationReady: true,
        })),
      loginStatus:
        overrides.loginStatus ?? vi.fn(),
      getLogin: overrides.getLogin ?? vi.fn(),
      cancelLogin:
        overrides.cancelLogin ??
        vi.fn(async () => ({
          loginId: "login-1",
          name: "linear",
          state: "cancelled",
          credentialCommitted: false,
          authorizationReady: true,
        })),
      logout: overrides.logout ?? vi.fn(async () => snapshot(server())),
    },
    window: { openExternal: overrides.openExternal ?? vi.fn(async () => {}) },
  }
  const { mcp } = desktop
  let next: DesktopMcpSnapshot | undefined
  let accepted: Awaited<ReturnType<typeof mcp.login>> | undefined
  const update = async (action: ReturnType<typeof vi.fn>, ...args: unknown[]) => {
    const { snapshot: current, ...result } = await action(...args)
    next = current
    return result
  }
  renderer.connection = {
    signal: new AbortController().signal,
    readAccessId: "mcp-grant",
    capabilities: async () => ({ mcpOAuth: { instanceId: "test-instance" } }),
    platform: { mcp: {
      list: async (options: unknown) => {
        if (!next) return mcp.snapshot(options)
        const result = next
        next = undefined
        return result
      },
      getConfig: mcp.getConfig,
      exportConfig: mcp.exportConfig,
      add: (...args: unknown[]) => update(mcp.add, ...args),
      update: (...args: unknown[]) => update(mcp.update, ...args),
      remove: (...args: unknown[]) => update(mcp.remove, ...args),
      setEnabled: (...args: unknown[]) => update(mcp.setEnabled, ...args),
      startLogin: async (...args: unknown[]) => {
        const operation = await mcp.login(...args)
        accepted = operation
        return { loginId: operation.loginId, operation }
      },
      getLoginRequest: async (...args: unknown[]) => {
        const operation = await mcp.loginStatus(...args) ?? accepted
        return { loginId: operation.loginId, operation }
      },
      getLogin: async (...args: unknown[]) => await mcp.getLogin(...args) ?? accepted,
      cancelLogin: mcp.cancelLogin,
      logout: async (...args: unknown[]) => { next = await mcp.logout(...args) },
    } },
  }
  Object.defineProperty(window, "desktop", { configurable: true, value: {
    window: desktop.window,
  } })
  return desktop
}

describe("MCP manager against the scoped daemon connection", () => {
  let root: Root
  let container: HTMLDivElement
  let notify: ReturnType<typeof vi.fn>

  beforeEach(() => {
    ;(
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe = vi.fn()
        unobserve = vi.fn()
        disconnect = vi.fn()
      }
    )
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))
    localStorage.clear()
    container = document.createElement("div")
    document.body.append(container)
    root = createRoot(container)
    notify = vi.fn()
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT
  })

  async function render(next: Partial<McpManagerProps> = {}): Promise<void> {
    const props: McpManagerProps = {
      query: "",
      addRequest: 0,
      refreshRequest: 0,
      notify,
      ...next,
    }
    await act(async () => root.render(<McpManager {...props} />))
    await act(async () => {
      await Promise.resolve()
    })
  }
  async function click(label: string): Promise<void> {
    const button = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.textContent?.trim() === label || item.getAttribute("aria-label") === label
    )
    expect(button, `button: ${label}`).toBeTruthy()
    await act(async () => {
      button!.click()
      await Promise.resolve()
    })
  }
  async function input(selector: string, value: string): Promise<void> {
    const element = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!
    expect(element).toBeTruthy()
    const prototype =
      element.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    await act(async () => {
      Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value)
      element.dispatchEvent(new Event("input", { bubbles: true }))
    })
  }
  function rows(): Element[] {
    return [...container.querySelectorAll("[data-extension-row]")]
  }

  it.each([false, true])(
    "cancels a queued snapshot read when leaving the page (refresh: %s)",
    async (refresh) => {
      const desktop = installDesktop()
      if (refresh) await render()
      const started = desktop.mcp.snapshot.mock.calls.length
      act(() =>
        root.render(
          <McpManager query="" addRequest={0} refreshRequest={refresh ? 1 : 0} notify={notify} />
        )
      )
      act(() => root.unmount())
      await act(async () => {
        await Promise.resolve()
      })
      expect(desktop.mcp.snapshot).toHaveBeenCalledTimes(started)
    }
  )

  it("reads once on mount and once per explicit refresh, without reloading for search", async () => {
    const desktop = installDesktop()
    await render()
    expect(desktop.mcp.snapshot).toHaveBeenCalledTimes(1)
    await render({ query: "linear" })
    expect(desktop.mcp.snapshot).toHaveBeenCalledTimes(1)
    await render({ refreshRequest: 1 })
    expect(desktop.mcp.snapshot).toHaveBeenCalledTimes(2)
    await render({ refreshRequest: 1 })
    expect(desktop.mcp.snapshot).toHaveBeenCalledTimes(2)
  })

  it("shows globally configured servers and never reads the old localStorage demo data", async () => {
    localStorage.setItem(
      'vykor:mcp:local:v1:"D:/project"',
      JSON.stringify({
        version: 1,
        document: {
          servers: [{ name: "demo-only", config: { type: "stdio", command: "node" } }],
          extras: {},
          wrapped: true,
        },
      })
    )
    const desktop = installDesktop({
      snapshot: vi.fn(async () =>
        snapshot(
          server({ name: "linear" }),
          server({ name: "beui", transport: "stdio", summary: "npx beui", authMode: "none" })
        )
      ),
    })

    await render()

    expect(desktop.mcp.snapshot).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain("linear")
    expect(container.textContent).toContain("beui")
    expect(container.textContent).not.toContain("demo-only")
  })

  it("filters and searches the global list", async () => {
    installDesktop({
      snapshot: vi.fn(async () =>
        snapshot(
          server({ name: "alpha" }),
          server({ name: "beta", enabled: false, summary: "https://beta.test/mcp" })
        )
      ),
    })
    await render()

    await click("已停用")
    expect(rows()).toHaveLength(1)
    expect(rows()[0]?.textContent).toContain("beta")

    await click("全部")
    await render({ query: "alpha" })
    expect(rows()).toHaveLength(1)
    expect(rows()[0]?.textContent).toContain("alpha")
  })

  it("toggles a server through the API and applies the returned snapshot", async () => {
    const desktop = installDesktop({
      snapshot: vi.fn(async () => snapshot(server({ name: "alpha" }))),
      setEnabled: vi.fn(async () => operation(snapshot(server({ name: "alpha", enabled: false })))),
    })
    await render()

    const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]')!
    await act(async () => {
      toggle.click()
      await Promise.resolve()
    })

    expect(desktop.mcp.setEnabled).toHaveBeenCalledWith({ name: "alpha", enabled: false }, { signal: expect.any(AbortSignal) })
    expect(container.textContent).toContain("已停用")
  })

  it("reports a saved-but-not-synced operation as a partial success", async () => {
    installDesktop({
      snapshot: vi.fn(async () => snapshot(server({ name: "alpha" }))),
      setEnabled: vi.fn(async () =>
        operation(snapshot(server({ name: "alpha", enabled: false })), {
          runtimeFailures: [{ runtimeId: "runtime-1", message: "reconnect failed" }],
        })
      ),
    })
    await render()

    const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]')!
    await act(async () => {
      toggle.click()
      await Promise.resolve()
    })

    expect(notify).toHaveBeenCalledWith(expect.stringContaining("同步到活动会话失败"))
  })

  it("shows OAuth actions only for OAuth HTTP servers", async () => {
    installDesktop({
      snapshot: vi.fn(async () =>
        snapshot(
          server({
            name: "linear",
            transport: "http",
            authMode: "oauth",
            authStatus: "not-logged-in",
          }),
          server({ name: "beui", transport: "stdio", authMode: "none", summary: "npx beui" })
        )
      ),
    })
    await render()

    await click("查看 beui 的 MCP 配置")
    expect(document.body.textContent).toContain("无需认证")
    expect(
      [...document.querySelectorAll("button")].some((item) =>
        ["浏览器授权", "重新授权", "退出登录"].includes(item.textContent?.trim() ?? "")
      )
    ).toBe(false)

    await click("查看 linear 的 MCP 配置")
    expect(document.body.textContent).toContain("浏览器授权")
  })

  it("refreshes the snapshot after an OAuth login", async () => {
    const desktop = installDesktop({
      snapshot: vi
        .fn()
        .mockResolvedValueOnce(
          snapshot(server({ name: "linear", authMode: "oauth", authStatus: "not-logged-in" }))
        )
        .mockResolvedValue(
          snapshot(server({ name: "linear", authMode: "oauth", authStatus: "valid" }))
        ),
      login: vi.fn(async () => ({
        loginId: "login-1",
        name: "linear",
        state: "completed",
        credentialCommitted: true,
        authorizationReady: true,
      })),
    })
    await render()

    await click("查看 linear 的 MCP 配置")
    await click("浏览器授权")

    expect(desktop.mcp.login).toHaveBeenCalledExactlyOnceWith("linear", {
      scopes: [], oauthInstanceId: "test-instance", requestId: expect.any(String), callbackMode: "local",
    }, { signal: expect.any(AbortSignal) })
    expect(document.body.textContent).toContain("已授权")
  })

  it("shows a pending OAuth operation and lets the user cancel it", async () => {
    const desktop = installDesktop({
      login: vi.fn(async () => ({
        loginId: "login-1",
        name: "linear",
        state: "pending",
        credentialCommitted: false,
        authorizationReady: true,
      })),
    })
    await render()
    await click("查看 linear 的 MCP 配置")
    await click("浏览器授权")
    expect(document.body.textContent).toContain("等待浏览器授权")
    await click("取消授权")
    expect(desktop.mcp.cancelLogin).toHaveBeenCalledWith("login-1", { signal: expect.any(AbortSignal) })
  })

  it.each([true, false])("leaves the browser closed after unmount (initial authorization ready: %s)", async (ready) => {
    vi.useFakeTimers()
    const pending = { loginId: "login-1", name: "linear", state: "pending", authorizationReady: true }
    const authorization = { ...pending, authorizationUrl: "https://mcp.linear.app/authorize?state=original" }
    const detail = Promise.withResolvers<typeof authorization>()
    const desktop = installDesktop({
      login: vi.fn(async () => ({ ...pending, authorizationReady: ready })),
      loginStatus: vi.fn(async () => pending),
      getLogin: vi.fn(() => detail.promise),
    })
    await render()
    await click("查看 linear 的 MCP 配置")
    await click("浏览器授权")
    if (!ready) await act(async () => { await vi.advanceTimersByTimeAsync(800) })
    expect(desktop.mcp.getLogin).toHaveBeenCalledOnce()

    await act(async () => root.render(null))
    await act(async () => detail.resolve(authorization))
    expect(desktop.window.openExternal).not.toHaveBeenCalled()

    await render()
    await act(async () => { await vi.advanceTimersByTimeAsync(800) })
    await click("查看 linear 的 MCP 配置")
    expect(desktop.window.openExternal).not.toHaveBeenCalled()
    if (ready) {
      await click("继续浏览器授权")
      expect(desktop.window.openExternal).toHaveBeenCalledExactlyOnceWith(authorization.authorizationUrl)
    } else {
      await click("取消授权")
      expect(desktop.mcp.cancelLogin).toHaveBeenCalledWith(pending.loginId, { signal: expect.any(AbortSignal) })
      expect(desktop.window.openExternal).not.toHaveBeenCalled()
    }
    expect(desktop.mcp.login).toHaveBeenCalledOnce()
  })

  it("leaves the browser closed when the daemon connection is invalidated", async () => {
    const pending = { loginId: "login-1", name: "linear", state: "pending", authorizationReady: true }
    const authorization = { ...pending, authorizationUrl: "https://mcp.linear.app/authorize?state=original" }
    const detail = Promise.withResolvers<typeof authorization>()
    const desktop = installDesktop({
      login: vi.fn(async () => pending),
      getLogin: vi.fn(() => detail.promise),
    })
    const connection = new AbortController()
    Object.assign(renderer.connection as object, { signal: connection.signal })
    await render()
    await click("查看 linear 的 MCP 配置")
    await click("浏览器授权")
    expect(desktop.mcp.getLogin).toHaveBeenCalledOnce()

    await act(async () => {
      connection.abort()
      detail.resolve(authorization)
    })
    expect(desktop.window.openExternal).not.toHaveBeenCalled()
  })

  it("lets the user retry opening the browser without starting another OAuth request", async () => {
    vi.useFakeTimers()
    const pending = { loginId: "login-1", name: "linear", state: "pending", authorizationReady: true }
    const authorization = { ...pending, authorizationUrl: "https://mcp.linear.app/authorize?state=original" }
    const desktop = installDesktop({
      login: vi.fn(async () => pending),
      getLogin: vi.fn(async () => authorization),
      openExternal: vi.fn(async () => {}).mockRejectedValueOnce(new Error("could not start browser")),
    })
    await render()
    await click("查看 linear 的 MCP 配置")
    await click("浏览器授权")
    await act(async () => { await vi.advanceTimersByTimeAsync(800) })
    expect(desktop.window.openExternal).toHaveBeenCalledExactlyOnceWith(authorization.authorizationUrl)

    await click("继续浏览器授权")
    expect(desktop.window.openExternal).toHaveBeenCalledTimes(2)
    expect(desktop.window.openExternal).toHaveBeenLastCalledWith(authorization.authorizationUrl)
    expect(desktop.mcp.login).toHaveBeenCalledOnce()
  })

  it("opens the browser for the original OAuth request when the POST response is lost", async () => {
    const pending = { loginId: "login-1", name: "linear", state: "pending", credentialCommitted: false, authorizationReady: true }
    const url = "https://mcp.linear.app/authorize?state=original"
    const desktop = installDesktop({
      login: vi.fn(async () => { throw new TypeError("Failed to fetch") }),
      loginStatus: vi.fn(async () => pending),
      getLogin: vi.fn(async () => ({ ...pending, authorizationUrl: url })),
    })
    await render()
    await click("查看 linear 的 MCP 配置")
    await click("浏览器授权")
    const { requestId } = desktop.mcp.login.mock.calls[0]![1]
    expect(desktop.mcp.login).toHaveBeenCalledOnce()
    expect(desktop.mcp.loginStatus).toHaveBeenCalledWith({ name: "linear", requestId, oauthInstanceId: "test-instance" }, { signal: expect.any(AbortSignal) })
    expect(desktop.window.openExternal).toHaveBeenCalledExactlyOnceWith(url)
    expect(document.body.textContent).toContain("等待浏览器授权")
  })

  it("reports a committed login truthfully when cancel arrives after commit", async () => {
    installDesktop({
      login: vi.fn(async () => ({
        loginId: "login-1",
        name: "linear",
        state: "pending",
        credentialCommitted: false,
        authorizationReady: true,
      })),
      cancelLogin: vi.fn(async () => ({
        loginId: "login-1",
        name: "linear",
        state: "completed",
        credentialCommitted: true,
        authorizationReady: true,
      })),
    })
    await render()
    await click("查看 linear 的 MCP 配置")
    await click("浏览器授权")
    await click("取消授权")
    expect(notify).toHaveBeenCalledWith("linear 授权已保存")
    expect(notify).not.toHaveBeenCalledWith("linear 授权已取消")
  })

  it("adds a server through the editor using a real config", async () => {
    const desktop = installDesktop({
      snapshot: vi.fn(async () => snapshot()),
    })
    await render()
    await render({ addRequest: 1 })

    await input('input[id$="-name"]', "beui")
    await input('input[id$="-command"]', "npx")
    await click("保存")

    expect(desktop.mcp.add).toHaveBeenCalledWith({
      name: "beui",
      config: { type: "stdio", command: "npx" },
    }, { signal: expect.any(AbortSignal) })
  })

  it("exports the real global config from the desktop API", async () => {
    const desktop = installDesktop({
      exportConfig: vi.fn(async () => ({
        mcpServers: { linear: { type: "http", url: "https://mcp.linear.app/mcp" } },
      })),
    })
    await render()

    await click("导出 JSON")

    expect(desktop.mcp.exportConfig).toHaveBeenCalledTimes(1)
    expect(document.querySelector<HTMLTextAreaElement>("#mcp-export-json")?.value).toContain(
      "mcp.linear.app"
    )
  })
})
