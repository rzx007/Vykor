// @vitest-environment jsdom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { VykorApiError, type PluginArchivePreview } from "@rzx/client"
import type { DesktopPluginInfo, DesktopPluginSnapshot } from "@shared/plugin-types"
import { ExtensionContext } from "../../../shell/desktop-extensions/context"

const toastMocks = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  info: vi.fn(),
  loading: vi.fn(),
  show: vi.fn(),
  update: vi.fn(),
  dismiss: vi.fn(),
}))

vi.mock("@renderer/lib/toast", () => ({ toast: toastMocks }))
vi.mock("@renderer/stores/desktop-session/sidebar-query", () => ({
  sidebarQuery: { revision: () => revision },
  useSidebarConnection: () => connection,
}))
vi.mock("streamdown", () => ({
  Streamdown: ({ children }: { children: string }) => <div>{children}</div>,
}))

import { PluginManager, type PluginManagerProps } from "../plugin-manager"

const snapshot: DesktopPluginSnapshot = { cwd: "D:/project", plugins: [], warnings: [] }
let revision = 0
const signal = new AbortController().signal
const plugins = {
  list: vi.fn(async () => snapshot),
  marketplaceCatalog: vi.fn(async () => ({ entries: [], sources: [] }) as unknown),
  previewArchive: vi.fn(),
  installArchive: vi.fn(),
  previewGit: vi.fn(),
  installGit: vi.fn(),
  enable: vi.fn(),
  disable: vi.fn(),
  uninstall: vi.fn(),
}
const initialConnection = { signal, library: async () => "test-library", platform: { plugins } }
let connection = initialConnection
const archive = new File(["archive contents"], "plugin.zip")
function archivePreview(
  displayName = "Archive Plugin",
  overrides: Partial<PluginArchivePreview> = {}
): PluginArchivePreview {
  return {
    archiveDigest: "archive-digest",
    identity: { id: "archive.plugin", name: "archive", version: "1.0.0", displayName },
    requestedPermissions: [],
    approvalRequired: false,
    inventory: {},
    diagnostics: [],
    ...overrides,
  }
}
const plugin = (overrides: Partial<DesktopPluginInfo> = {}): DesktopPluginInfo => ({
  identity: { id: "alpha", name: "alpha", version: "1.0.0", displayName: "Alpha" },
  origin: "native",
  scope: "user",
  enabled: true,
  installation: "installed",
  activation: "active",
  runtimeStatus: {
    state: "pending_reload",
    message: "已启用，下一次对话生效。",
    action: "reload",
  },
  inventory: {},
  permissions: { requested: [], approved: [], missing: [] },
  diagnostics: [],
  ...overrides,
})
const populatedSnapshot: DesktopPluginSnapshot = {
  cwd: "D:/project",
  warnings: [],
  plugins: [
    plugin(),
    plugin({
      identity: { id: "beta", name: "beta", version: "2.0.0", displayName: "Beta" },
      enabled: false,
      activation: "partial",
      runtimeStatus: {
        state: "failed",
        code: "snapshot_missing",
        message: "加载失败：插件文件不完整，请重新导入插件包。",
        action: "reimport",
      },
    }),
    plugin({
      identity: { id: "managed", name: "managed", version: "1.0.0", displayName: "Managed" },
      scope: "managed",
    }),
  ],
}

describe("PluginManager archive import", () => {
  let root: Root
  let host: HTMLDivElement
  let props: PluginManagerProps

  beforeEach(() => {
    revision = 0
    connection = initialConnection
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
    vi.clearAllMocks()
    Object.values(plugins).forEach((method) => method.mockReset())
    plugins.list.mockResolvedValue(snapshot)
    plugins.marketplaceCatalog.mockResolvedValue({ entries: [], sources: [] })
    plugins.previewArchive.mockResolvedValue(archivePreview())
    plugins.installArchive.mockResolvedValue({ message: "installed" })
    Object.defineProperty(window, "desktop", {
      configurable: true,
      value: {
        plugins: {
          loadIcon: vi.fn(async () => "data:image/png;base64,aGVsbG8="),
          reload: vi.fn(async () => snapshot),
        },
      },
    })
    host = document.createElement("div")
    document.body.append(host)
    root = createRoot(host)
    props = {
      query: "",
      addRequest: 0,
      gitAddRequest: 0,
      refreshRequest: 0,
      projectPath: "D:/project",
      notify: vi.fn(),
    }
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
    delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT
  })

  const api = (): {
    snapshot: ReturnType<typeof vi.fn>
    reload: ReturnType<typeof vi.fn>
    previewArchive: ReturnType<typeof vi.fn>
    installArchive: ReturnType<typeof vi.fn>
    previewGit: ReturnType<typeof vi.fn>
    installGit: ReturnType<typeof vi.fn>
    enable: ReturnType<typeof vi.fn>
    disable: ReturnType<typeof vi.fn>
    uninstall: ReturnType<typeof vi.fn>
  } => ({ ...window.desktop!.plugins, ...plugins, snapshot: plugins.list }) as never

  async function render(next: Partial<PluginManagerProps> = {}): Promise<void> {
    props = { ...props, ...next }
    await act(async () => {
      root.render(<PluginManager {...props} />)
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  async function click(label: string): Promise<void> {
    const target = [
      ...document.querySelectorAll<HTMLElement>("button, [aria-label], [role='menuitem']"),
    ].find(
      (item) => item.textContent?.trim() === label || item.getAttribute("aria-label") === label
    )
    expect(target, `interactive control: ${label}`).toBeTruthy()
    await act(async () => {
      target!.click()
      await Promise.resolve()
      await Promise.resolve()
    })
  }

  async function requestImport(file: File | null = archive): Promise<void> {
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!
    const showPicker = vi.spyOn(input, "click").mockImplementation(() => {})
    try {
      await render({ addRequest: props.addRequest + 1 })
      if (!file || !showPicker.mock.calls.length) return
      Object.defineProperty(input, "files", { configurable: true, value: [file] })
      await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })))
    } finally {
      showPicker.mockRestore()
    }
  }

  it("reports only the active market detail so hidden installed content cannot restore the page heading", async () => {
    plugins.marketplaceCatalog.mockResolvedValue({
        sources: [],
        entries: [
          {
            sourceId: "market",
            compatible: true,
            updateAvailable: false,
            plugin: {
              id: "market.plugin",
              name: "Market",
              version: "1.0.0",
              description: "市场插件",
              category: "productivity",
              componentTypes: [],
              requires: { host: ">=1.2.20" },
              source: { repository: "https://example.com", path: "plugin", commit: "a".repeat(40) },
            },
          },
        ],
    })
    const onDetailChange = vi.fn()
    await render({ onDetailChange })
    const marketTab = host.querySelector<HTMLButtonElement>(
      '[role="tab"][data-tabs-value="marketplace"]'
    )
    expect(marketTab).toBeTruthy()
    await act(async () => marketTab!.click())
    await click("查看 Market 详情")
    expect(onDetailChange).toHaveBeenLastCalledWith(true)
    expect(host.querySelector('[aria-label="插件浏览方式"]')).toBeNull()
    await render({ refreshRequest: 1 })
    expect(onDetailChange).toHaveBeenLastCalledWith(true)
    await click("返回插件市场")
    expect(onDetailChange).toHaveBeenLastCalledWith(false)
    expect(host.querySelector('[aria-label="插件浏览方式"]')).toBeTruthy()
  })

  async function requestGitImport(): Promise<void> {
    await render({ gitAddRequest: props.gitAddRequest + 1 })
  }

  async function typeInto(label: string, value: string): Promise<void> {
    const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
    expect(input, `input: ${label}`).toBeTruthy()
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
    expect(setValue, "HTMLInputElement value setter").toBeTruthy()
    await act(async () => {
      setValue!.call(input, value)
      input!.dispatchEvent(new Event("input", { bubbles: true }))
      await Promise.resolve()
    })
  }

  it("keeps install actions out of the plugin page body", async () => {
    await render()

    expect(host.textContent).not.toContain("安装插件")
    expect(host.textContent).not.toContain("导入插件包")
    expect(host.textContent).not.toContain("从 Git 安装")
    expect(host.textContent).not.toContain("添加插件配置")
  })

  it.each([
    ["win32", "x64"], ["darwin", "arm64"], ["linux", "x64"], ["linux", "arm64"],
  ])("offers market browsing without built-in packs on %s/%s", async (platform, arch) => {
    const previous = Object.getOwnPropertyDescriptor(window, "electron")
    Object.defineProperty(window, "electron", {
      configurable: true, value: { process: { platform, arch } },
    })
    try {
      await render()
      expect(host.querySelector('[aria-label="内置研究与写作"]')).toBeNull()
      expect(host.querySelector('[aria-label="内置演示文稿"]')).toBeNull()
      const marketTab = host.querySelector<HTMLButtonElement>(
        '[role="tab"][data-tabs-value="marketplace"]'
      )
      expect(marketTab).not.toBeNull()
      await act(async () => marketTab!.click())
      expect(marketTab?.getAttribute("aria-selected")).toBe("true")
      expect(api().previewArchive).not.toHaveBeenCalled()
    } finally {
      if (previous) Object.defineProperty(window, "electron", previous)
      else delete (window as unknown as { electron?: unknown }).electron
    }
  })

  it.each([
    ["vykor.knowledge-work", "研究与写作", true],
    ["vykor.knowledge-work", "研究与写作", false],
    ["vykor.office-work", "演示文稿", true],
    ["vykor.office-work", "演示文稿", false],
  ] as const)("manages an existing %s installation normally (%s, enabled=%s)", async (id, name, enabled) => {
    const installed = plugin({
      identity: {
        id, name: id, displayName: name,
        version: id === "vykor.knowledge-work" ? "1.0.0" : "0.1.0",
      }, enabled,
    })
    api().snapshot.mockResolvedValue({ ...snapshot, plugins: [installed] })
    const operation = enabled ? api().disable : api().enable
    operation.mockImplementation(async () => {
      plugins.list.mockResolvedValue({ ...snapshot, plugins: [{ ...installed, enabled: !enabled }] })
      return { message: "updated" }
    })
    await render()

    expect(host.querySelector(`[aria-label="查看 ${name} 详情"]`)).not.toBeNull()
    expect(host.querySelector(`[aria-label="更新${name}"]`)).toBeNull()
    expect(api().previewArchive).not.toHaveBeenCalled()
    expect(api().uninstall).not.toHaveBeenCalled()
    await click(`${enabled ? "禁用" : "启用"} ${name}`)
    expect(operation).toHaveBeenCalledWith(id, { cwd: "D:/project" }, { signal })
    expect(host.querySelector(`[aria-label="${enabled ? "启用" : "禁用"} ${name}"]`)).not.toBeNull()
    expect(props.notify).toHaveBeenCalledWith(`${name} 已${enabled ? "禁用" : "启用"}。`)
  })

  it("explains App permissions in the host approval dialog", async () => {
    api().previewArchive.mockResolvedValue(archivePreview("UI Fixture", {
      approvalRequired: true,
      requestedPermissions: ["ui:render", "ui:invoke-own-tools", "pluginData:write"],
    }))
    await render()
    await requestImport()
    expect(document.body.textContent).toContain("显示插件的隔离交互界面")
    expect(document.body.textContent).toMatch(/请求插件自身工具，按工具授权确认[\s\S]*允许已声明的应用专用工具自动保存插件自身数据；工作区导出仍单独确认/)
    expect(document.body.textContent).not.toContain("UI 定义")
  })

  it("shows the validation error for an invalid installation in its details", async () => {
    api().snapshot.mockResolvedValue({
      ...snapshot,
      plugins: [
        plugin({
          installation: "invalid",
          activation: "inactive",
          diagnostics: [{ severity: "error", phase: "validate", code: "plugin_ui_retired", message: "此插件使用了已停用的界面声明。" }],
        }),
      ],
    })
    await render()
    await click("查看 Alpha 详情")
    await click("管理")
    expect(document.body.textContent).toContain("此插件使用了已停用的界面声明。")
  })

  it("opens a Git install dialog from the top-menu request and installs with cwd", async () => {
    api().previewGit.mockResolvedValue({
      identity: { id: "git", name: "Git Plugin", version: "1.0.0" },
      sourceDigest: "preview-digest", requestedPermissions: [], approvalRequired: false,
    })
    api().installGit.mockResolvedValue({ message: "installed" })
    await render()
    await requestGitImport()

    const dialog = document.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain("从 Git 安装插件")
    expect(dialog?.textContent).toContain("branch、tag 或 commit 可不填")

    await typeInto("Git 插件地址", "https://github.com/acme/plugin.git")
    await typeInto("Git ref", "v1.0.0")
    await click("安装")

    expect(api().previewGit).toHaveBeenCalledWith({
      cwd: "D:/project",
      url: "https://github.com/acme/plugin.git",
      ref: "v1.0.0",
    }, { signal })
    expect(api().installGit).toHaveBeenCalledExactlyOnceWith({
      cwd: "D:/project", url: "https://github.com/acme/plugin.git", ref: "v1.0.0",
      expectedSourceDigest: "preview-digest", approvedPermissions: [],
    }, { signal })
    expect(props.notify).toHaveBeenCalledWith("Git Plugin 已安装或更新，将在下次对话中生效。")
  })

  it("runs a top-menu import request after the initial snapshot has finished", async () => {
    let resolveSnapshot!: (value: typeof snapshot) => void
    api().snapshot.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSnapshot = resolve
        })
    )
    await render()
    await requestImport()

    expect(api().previewArchive).not.toHaveBeenCalled()
    await act(async () => {
      resolveSnapshot(snapshot)
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(api().previewArchive).toHaveBeenCalledWith({ cwd: "D:/project", archive }, { signal })
  })

  it("refreshes the market through a read instead of reloading active runtimes", async () => {
    await render();
    api().reload.mockRejectedValue(new Error("Cannot reload plugins while session runs are active"));
    api().snapshot.mockResolvedValue(populatedSnapshot);

    await render({ refreshRequest: 1 });

    expect(host.textContent).toContain("Alpha");
    expect(api().snapshot).toHaveBeenCalledTimes(2);
    expect(api().reload).not.toHaveBeenCalled();
    expect(toastMocks.error).not.toHaveBeenCalled();
  });

  it("handles a refresh requested while an archive import is still in progress", async () => {
    let finishImport!: (value: PluginArchivePreview) => void;
    api().previewArchive.mockImplementationOnce(() => new Promise(resolve => { finishImport = resolve; }));
    await render();
    await requestImport();
    await render({ refreshRequest: 1 });
    api().snapshot.mockResolvedValue(populatedSnapshot);

    await act(async () => { finishImport(archivePreview("Archive Plugin", { approvalRequired: true })); });

    expect(host.textContent).toContain("Alpha");
    expect(api().snapshot).toHaveBeenCalledTimes(2);
  });

  it("queues the next selected file while the current archive preview is busy", async () => {
    let resolveImport!: (value: PluginArchivePreview) => void
    api().previewArchive.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveImport = resolve
        })
    )
    await render()
    await requestImport()
    const second = new File(["another archive"], "another.zip")
    await requestImport(second)

    expect(api().previewArchive).toHaveBeenCalledTimes(1)
    expect(api().previewArchive).toHaveBeenCalledWith({ cwd: "D:/project", archive }, { signal })
    await act(async () => resolveImport(archivePreview()))
    expect(api().previewArchive).toHaveBeenNthCalledWith(2, { cwd: "D:/project", archive: second }, { signal })
  })

  it("keeps cancellation silent", async () => {
    await render()
    await requestImport(null)

    expect(api().previewArchive).not.toHaveBeenCalled()
    expect(props.notify).not.toHaveBeenCalled()
    expect(document.querySelector('[role="alert"]')).toBeNull()
  })

  it("sends only the optional session permissions the user selected", async () => {
    api().previewArchive.mockResolvedValue(archivePreview("记录", {
      approvalRequired: true,
      requestedPermissions: ["desktop:render", "desktop:session.readContent", "desktop:session.readSummary"],
    }))
    await render()
    await requestImport()
    const summary = document.querySelector<HTMLElement>('[role="switch"][data-permission="desktop:session.readSummary"]')!
    const content = document.querySelector<HTMLElement>('[role="switch"][data-permission="desktop:session.readContent"]')!
    expect(summary.getAttribute("aria-checked")).toBe("false")
    await act(async () => content.click())
    expect(content.getAttribute("aria-checked")).toBe("true")
    await act(async () => content.click())
    await act(async () => summary.closest("label")!.click())
    expect(summary.getAttribute("aria-checked")).toBe("true")
    expect(api().installArchive).not.toHaveBeenCalled()
    await click("安装")
    expect(api().installArchive).toHaveBeenCalledExactlyOnceWith({
      cwd: "D:/project", archive, expectedArchiveDigest: "archive-digest",
      approvedPermissions: ["desktop:render", "desktop:session.readSummary"],
    }, { signal })
  })

  it("shows one accessible permission confirmation and confirms without resending permissions", async () => {
    api().previewArchive.mockResolvedValue(archivePreview("Archive Plugin", {
      approvalRequired: true,
      requestedPermissions: [
        "filesystem:read:workspace",
        "network:api.example.com",
      ],
    }))
    api().installArchive.mockImplementationOnce(async () => {
      api().snapshot.mockRejectedValueOnce(new Error("list unavailable"))
    })
    await render()
    await requestImport()

    const dialog = document.querySelector('[role="alertdialog"]')
    expect(dialog?.textContent).toContain("安装「Archive Plugin」？")
    expect(dialog?.textContent).toContain("该插件需要以下权限才能正常工作。")
    expect(dialog?.textContent).toContain("文件访问")
    expect(dialog?.textContent).toContain("read:workspace")
    expect(dialog?.textContent).toContain("网络访问")
    const labelledBy = dialog?.getAttribute("aria-labelledby")
    const describedBy = dialog?.getAttribute("aria-describedby")
    expect(labelledBy).toBeTruthy()
    expect(describedBy).toBeTruthy()
    expect(document.getElementById(labelledBy!)?.textContent).toContain("安装「Archive Plugin」？")
    expect(document.getElementById(describedBy!)?.textContent).toContain(
      "该插件需要以下权限才能正常工作。"
    )

    await click("安装")

    expect(api().installArchive).toHaveBeenCalledExactlyOnceWith({
      cwd: "D:/project", archive, expectedArchiveDigest: "archive-digest",
      approvedPermissions: ["filesystem:read:workspace", "network:api.example.com"],
    }, { signal })
    expect(props.notify).toHaveBeenCalledWith(expect.stringContaining("插件列表可刷新"))
  })

  it("discards the selected archive when permission confirmation is cancelled", async () => {
    api().previewArchive.mockResolvedValue(archivePreview("Archive Plugin", {
      approvalRequired: true,
      requestedPermissions: ["process:node"],
    }))
    await render()
    await requestImport()

    await click("取消")

    expect(api().installArchive).not.toHaveBeenCalled()
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
  })

  it("discards a preview received after switching to another project", async () => {
    let finishPreview!: (value: PluginArchivePreview) => void
    plugins.previewArchive.mockImplementationOnce(() => new Promise(resolve => { finishPreview = resolve }))
    await render()
    await requestImport()
    await render({ projectPath: "D:/other-project" })

    await act(async () => finishPreview(archivePreview()))

    expect(plugins.installArchive).not.toHaveBeenCalled()
    expect(document.querySelector('[role="alertdialog"]')).toBeNull()
  })

  it("does not reopen the system picker when the same window reconnects", async () => {
    await render()
    await requestImport(null)
    const clickPicker = vi.spyOn(HTMLInputElement.prototype, "click")
    try {
      revision += 1
      await render()
      expect(clickPicker).not.toHaveBeenCalled()
      expect(plugins.previewArchive).not.toHaveBeenCalled()
    } finally {
      clickPicker.mockRestore()
    }
  })

  it.each(["project switch", "reconnect"] as const)("shows the new installed list after a %s", async (change) => {
    plugins.list.mockResolvedValueOnce(populatedSnapshot)
    await render()
    expect(host.textContent).toContain("Alpha")

    const cwd = change === "project switch" ? "D:/other-project" : props.projectPath
    if (change === "reconnect") {
      connection = { ...initialConnection, signal: new AbortController().signal }
      revision += 1
    }
    plugins.list.mockResolvedValueOnce({
      cwd,
      warnings: [],
      plugins: [plugin({ identity: { id: "gamma", name: "gamma", version: "1.0.0", displayName: "Gamma" } })],
    })
    await render({ projectPath: cwd })

    expect(plugins.list).toHaveBeenLastCalledWith({ cwd, signal: connection.signal })
    expect(host.textContent).toContain("Gamma")
    expect(host.textContent).not.toContain("Alpha")
  })

  it("reports a failed import and allows another import", async () => {
    api().previewArchive
      .mockResolvedValueOnce(archivePreview())
      .mockResolvedValueOnce(archivePreview("Retry Plugin"))
    api().installArchive.mockRejectedValueOnce(new VykorApiError("插件包已变化", 409, { code: "plugin_archive_changed" }))
    await render()
    await requestImport()

    expect(toastMocks.error).toHaveBeenCalledWith("请重新选择插件包。", "plugin_archive_changed")
    expect(toastMocks.info).not.toHaveBeenCalled()

    await requestImport()
    expect(api().previewArchive).toHaveBeenCalledTimes(2)
    expect(props.notify).toHaveBeenCalledWith("Retry Plugin 已安装或更新，将在下次对话中生效。")
  })

  it.each(["archive", "git"] as const)("uses an info toast when a plugin in use blocks an update from %s", async (source) => {
    const install = source === "archive" ? api().installArchive : api().installGit
    install.mockRejectedValueOnce(new VykorApiError("插件运行环境正在使用，请等当前任务结束后重试。", 409, {
      code: "plugin_in_use",
    }))
    await render()
    if (source === "archive") {
      await requestImport()
    } else {
      api().previewGit.mockResolvedValueOnce({
        identity: { id: "git", name: "Git Plugin", version: "2.0.0" },
        sourceDigest: "preview-digest", requestedPermissions: [], approvalRequired: false,
      })
      await requestGitImport()
      await typeInto("Git 插件地址", "https://github.com/acme/plugin.git")
      await click("安装")
    }

    expect(install).toHaveBeenCalledOnce()
    expect(toastMocks.info).toHaveBeenCalledExactlyOnceWith("插件正在使用，等当前任务结束后再更新。")
    expect(toastMocks.error).not.toHaveBeenCalled()
    expect(props.notify).not.toHaveBeenCalled()
  })

  it("treats an unknown result as a refreshable warning rather than installation", async () => {
    api().installArchive.mockRejectedValueOnce(new TypeError("connection lost"))
    await render()
    await requestImport()

    expect(toastMocks.success).toHaveBeenCalledWith(
      "安装结果暂时无法确认，请刷新插件列表。",
      undefined
    )
    expect(api().installArchive).toHaveBeenCalledOnce()
    expect(api().snapshot).toHaveBeenLastCalledWith({ cwd: "D:/project", signal })
    expect(props.notify).not.toHaveBeenCalled()
  })

  it("does not access legacy plugin localStorage while rendering or importing", async () => {
    const getItem = vi.spyOn(Storage.prototype, "getItem")
    const setItem = vi.spyOn(Storage.prototype, "setItem")
    const removeItem = vi.spyOn(Storage.prototype, "removeItem")
    await render()
    await requestImport(null)

    expect(getItem).not.toHaveBeenCalled()
    expect(setItem).not.toHaveBeenCalled()
    expect(removeItem).not.toHaveBeenCalled()
  })

  it("filters a populated plugin list by query and attention state", async () => {
    api().snapshot.mockResolvedValue(populatedSnapshot)
    await render({ query: "beta" })

    expect(host.querySelectorAll("[data-extension-row]")).toHaveLength(1)
    expect(host.textContent).toContain("Beta")
    expect(host.textContent).not.toContain("Alpha ·")

    await render({ query: "" })
    await click("需处理")

    expect(host.querySelectorAll("[data-extension-row]")).toHaveLength(1)
    expect(host.textContent).toContain("Beta")
    expect(host.textContent).not.toContain("Managed ·")
  })

  it("shows runtime status in the plugin list and details", async () => {
    api().snapshot.mockResolvedValue(populatedSnapshot)
    await render()

    expect(host.textContent).toContain("已启用，下一次对话生效。")
    expect(host.textContent).toContain("加载失败：插件文件不完整，请重新导入插件包。")

    await click("查看 Beta 详情")
    await click("管理")

    const dialog = document.querySelector('[role="dialog"]')
    expect(dialog?.textContent).toContain("运行状态")
    expect(dialog?.textContent).toContain("加载失败：插件文件不完整，请重新导入插件包。")
    expect(dialog?.textContent).toContain("请重新导入插件包。")
  })

  it("disables a user plugin with its project context and updates the list snapshot", async () => {
    api().snapshot.mockResolvedValue(populatedSnapshot)
    api().disable.mockImplementation(async () => {
      api().snapshot.mockResolvedValue({ ...populatedSnapshot, plugins: populatedSnapshot.plugins.filter((item) => item.identity.id !== "alpha") })
      return { message: "disabled" }
    })
    await render()

    await click("禁用 Alpha")

    expect(api().disable).toHaveBeenCalledWith("alpha", { cwd: "D:/project" }, { signal })
    expect(host.textContent).not.toContain("Alpha ·")
    expect(host.textContent).toContain("Beta")
  })

  it("uninstalls a user plugin through its confirmation dialog and updates the list snapshot", async () => {
    api().snapshot.mockResolvedValue(populatedSnapshot)
    api().uninstall.mockImplementation(async () => {
      api().snapshot.mockResolvedValue({ ...populatedSnapshot, plugins: populatedSnapshot.plugins.filter((item) => item.identity.id !== "alpha") })
      return { message: "uninstalled" }
    })
    await render()

    await click("Alpha 更多操作")
    await click("卸载")
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
      "卸载插件 Alpha？"
    )
    await click("确认卸载")

    expect(api().uninstall).toHaveBeenCalledWith("alpha", { cwd: "D:/project" }, { signal })
    expect(host.textContent).not.toContain("Alpha ·")
  })

  it.each([
    ["Cannot uninstall plugins while session runs are active", "当前有任务正在运行，请等待任务结束后再卸载插件。"],
    ["Plugin not found for user: alpha", "Plugin not found for user: alpha"],
  ])("shows the full uninstall failure in the confirmation dialog: %s", async (reason, expected) => {
    api().snapshot.mockResolvedValue(populatedSnapshot)
    api().uninstall.mockRejectedValue(new Error(`Error invoking remote method 'plugin:uninstall': VykorApiError: ${reason}`))
    await render()
    await click("Alpha 更多操作")
    await click("卸载")
    await click("确认卸载")

    expect(document.querySelector('[role="alertdialog"] [role="alert"]')?.textContent).toBe(expected)
    expect(toastMocks.error).toHaveBeenCalledWith(expected, undefined)
    expect(host.textContent).toContain("Alpha")
    expect(document.querySelector('[role="alertdialog"]')?.textContent).not.toContain("Error invoking remote method")
  })

  it("keeps managed plugin controls disabled and never starts a mutation", async () => {
    api().snapshot.mockResolvedValue(populatedSnapshot)
    await render()

    const managedSwitch = document.querySelector<HTMLElement>('[aria-label="禁用 Managed"]')
    expect(managedSwitch?.hasAttribute("data-disabled")).toBe(true)
    await click("Managed 更多操作")
    const uninstall = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent?.trim() === "卸载"
    )
    expect(uninstall?.getAttribute("data-disabled")).not.toBeNull()
    await act(async () => uninstall?.click())

    expect(api().enable).not.toHaveBeenCalled()
    expect(api().disable).not.toHaveBeenCalled()
    expect(api().uninstall).not.toHaveBeenCalled()
  })

  it("opens a detail page and keeps management in the manage dialog", async () => {
    api().snapshot.mockResolvedValue(populatedSnapshot)
    await render()

    await click("查看 Alpha 详情")

    expect(host.querySelector('[aria-label="Alpha 插件详情"]')).not.toBeNull()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    await click("管理")
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("alpha@1.0.0")
  })

  it("shows author content and icon, passes the full prompt with its plugin, and returns to the filtered list", async () => {
    const alpha = plugin({
      presentation: {
        icon: "https://example.test/icon.png",
        description: "整理资料",
        introduction: "生成带来源的报告。",
        author: { name: "Example" },
        prompts: [{ title: "写报告", prompt: "根据资料生成完整报告。" }],
      },
    })
    api().snapshot.mockResolvedValue({
      ...snapshot,
      plugins: [alpha, populatedSnapshot.plugins[1]!],
    })
    const onUse = vi.fn(async () => undefined)
    await render({ query: "Alpha", onUse })
    expect(host.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,aGVsbG8=")
    expect(window.desktop.plugins.loadIcon).toHaveBeenCalledWith({ src: alpha.presentation!.icon })
    await click("查看 Alpha 详情")
    expect(host.textContent).toContain("生成带来源的报告。")
    expect(host.textContent).toContain("Example")
    expect(host.textContent).not.toContain("已连接的账户")
    await click("使用示例：写报告")
    expect(onUse).toHaveBeenCalledExactlyOnceWith(alpha, "根据资料生成完整报告。")
    await click("立即使用")
    expect(onUse).toHaveBeenLastCalledWith(alpha, "")
    await click("返回插件")
    expect(host.querySelectorAll("[data-extension-row]")).toHaveLength(1)
  })

  it("disables quick use for a failed plugin", async () => {
    api().snapshot.mockResolvedValue(populatedSnapshot)
    const onUse = vi.fn(async () => undefined)
    await render({ onUse })
    await click("查看 Beta 详情")
    const button = [...host.querySelectorAll("button")].find(
      (item) => item.textContent?.trim() === "立即使用"
    )
    expect(button?.disabled).toBe(true)
    await click("立即使用")
    expect(onUse).not.toHaveBeenCalled()
  })

  it("keeps the selected installation and its desktop preferences in the same scope", async () => {
    const user = plugin({
      inventory: { desktop: 1 },
      presentation: { prompts: [{ title: "写报告", prompt: "写报告" }] },
    })
    const managed = plugin({
      ...user, scope: "managed", identity: { ...user.identity, displayName: "组织版" },
    })
    api().snapshot.mockResolvedValue({ ...snapshot, plugins: [user, managed] })
    await act(async () => {
      root.render(
        <ExtensionContext.Provider value={{
          snapshot: {
            revision: 1, connectionGeneration: 1, sourceKey: "local", online: true,
            localAssets: [], reloadRequiredBindings: [],
            prefs: { startVisual: "builtin", brand: null, floating: {} },
            entries: [{
              scope: "managed", sourceKey: "local", version: "1.0.0", pluginId: "alpha",
              id: "prefs", placement: "settings.extension", title: "组织偏好",
              packageDigest: "digest", approvedCapabilities: [], requiredCapabilities: [],
            }],
            settingsByPlugin: { alpha: [{ id: "dense", type: "boolean", title: "紧凑", default: true }] },
          },
          context: { page: "plugins", theme: "light", reducedMotion: false },
          windowVisible: true, catalogError: false, refreshCatalog: vi.fn(),
          save: vi.fn(), open: vi.fn(), close: vi.fn(), importVisual: vi.fn(),
        }}>
          <PluginManager {...props} onUse={vi.fn()} />
        </ExtensionContext.Provider>
      )
    })
    await click("查看 Alpha 详情")
    expect(host.querySelector('[aria-label="插件偏好"]')).toBeNull()
    await click("返回插件")
    await click("查看 组织版 详情")
    expect(host.querySelector('[aria-label="组织版 插件详情"]')).not.toBeNull()
    expect(host.querySelector('[aria-label="插件偏好"]')?.textContent).toContain("紧凑")
    expect(host.querySelector<HTMLButtonElement>('[aria-label="使用示例：写报告"]')?.disabled).toBe(true)
  })

  it("keeps missing-permission use blocked in the shared detail without repeating its summary", async () => {
    const alpha = plugin({
      presentation: {
        description: "整理资料",
        prompts: [{ title: "写报告", prompt: "根据资料生成完整报告。" }],
      },
      permissions: { requested: ["ui:render"], approved: [], missing: ["ui:render"] },
    })
    api().snapshot.mockResolvedValue({ ...snapshot, plugins: [alpha] })
    const onUse = vi.fn(async () => undefined)
    await render({ onUse })
    await click("查看 Alpha 详情")
    const detail = host.querySelector('[aria-label="Alpha 插件详情"]')!
    expect(detail.textContent?.split("整理资料")).toHaveLength(2)
    expect(detail.textContent).not.toContain("作者暂未提供")
    const use = [...detail.querySelectorAll("button")].find(
      (item) => item.textContent === "立即使用"
    )!
    const example = detail.querySelector<HTMLButtonElement>('[aria-label="使用示例：写报告"]')!
    expect(use.disabled).toBe(true)
    expect(example.disabled).toBe(true)
    await click("立即使用")
    await click("使用示例：写报告")
    expect(onUse).not.toHaveBeenCalled()
    await click("管理")
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("alpha@1.0.0")
  })

  it("falls back when an author icon fails to load", async () => {
    api().snapshot.mockResolvedValue({
      ...snapshot,
      plugins: [plugin({ presentation: { icon: "https://example.test/broken.png" } })],
    })
    await render()
    const image = host.querySelector("img")!
    const parent = image.parentElement!
    await act(async () => image.dispatchEvent(new Event("error")))
    expect(parent.querySelector("img")).toBeNull()
    expect(parent.querySelector("svg")).not.toBeNull()
  })

  it("hides my-plugins and keeps a single empty prompt when nothing is installed", async () => {
    await render()

    expect(host.textContent).toContain("已安装")
    expect(host.textContent).toContain("还没有插件")
    expect(host.textContent).not.toContain("导入本地插件包")
    expect(host.textContent).not.toContain("我的插件")
    expect(host.textContent).not.toContain("还没有安装插件")
    expect(
      [...host.querySelectorAll("button")].filter((item) => item.textContent?.trim() === "导入插件")
    ).toHaveLength(0)
  })

  it("does not flash my-plugins while the snapshot is still loading", async () => {
    api().snapshot.mockImplementationOnce(() => new Promise(() => undefined))
    await render()

    expect(host.querySelector('[aria-label="正在加载插件"]')).not.toBeNull()
    expect(host.textContent).not.toContain("我的插件")
    expect(host.textContent).not.toContain("还没有插件")
  })

  it("keeps my-plugins when installed plugins are filtered to an empty list", async () => {
    api().snapshot.mockResolvedValue(populatedSnapshot)
    await render({ query: "does-not-exist" })

    expect(host.textContent).toContain("我的插件")
    expect(host.textContent).toContain("没有找到匹配的插件")
    expect(host.textContent).not.toContain("还没有插件")
  })
})
