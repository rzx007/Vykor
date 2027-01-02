# Vykor Desktop

## Daemon 常驻

「设置 → 常规 → 后台持续运行」控制用户级 `daemon.autoStart` 和实际系统服务。开启后，当前用户登录时会启动 daemon，异常退出后由操作系统恢复；关闭不会删除会话或定时任务。

真正首次安装且尚未开启常驻时，侧边栏底部会显示一次「保持后台运行」引导。开启成功或选择「暂不开启」后该区域永久消失；升级安装不会补发引导。安装身份和引导状态保存在 Desktop 的 `desktop-preferences.json`，与 `daemon.autoStart` 分开管理。

Desktop 和 CLI 可以共用独立 daemon。桌面主进程用 `@rzx/client/service` 查找或按需拉起无窗口后台，工作台通过 `@rzx/client` 处理会话、附件和权限请求并订阅事件。后台声明支持浏览器桥接时，桌面会接入桥接，供 Agent 请求操作本机浏览器标签页。
可信桌面主窗口复用普通会话的 SDK 连接，直接读写定时任务、项目、会话 Git 审阅、附件存储、插件、技能、MCP、渠道和 daemon 设置，也直接订阅定时活动和终端流。Main 为窗口领取和撤销凭据，并执行系统对话框、原生能力、离线文件操作及本机维护。无窗口入口、登记和系统启动项使用 `@vykor/server/daemon-host`。应用安装包自带后台，窗口关闭后按需进程可继续处理任务。常驻开关控制登录启动与异常恢复。

内置便签通过 IPC 读写 `data/desktop/notes/`，关闭后台后仍可以编辑。升级会在保留旧库和 Markdown 的前提下导入。桌面设置可同时备份后台会话和本地便签，或将旧备份恢复到新目录。 [便签主进程说明](src/main/features/notes/README.md)

Electron + React desktop shell for Vykor.

从「视图 → 下载中心」查看插件和内置浏览器的下载记录。下载时，标题栏也会显示任务数。详见[下载中心](src/main/features/downloads/README.md)。

主进程启动顺序和数据根选择见 [src/main/README.md](src/main/README.md)。

## Structure

- [src/main/core](src/main/core/README.md)：应用上下文、Linux 输入法启动配置、窗口管理、界面调用注册及退出流程。
- `src/main/features/main-window`: primary application window behavior.
- [src/main/features/tray](src/main/features/tray/README.md)：托盘、系统通知、原会话跳转、直接回复和一次性授权按钮。
- [src/main/features/clipboard](src/main/features/clipboard/README.md)：剪贴板读写和原生文本菜单。
- `src/main/features/pet`: transparent desktop Pet window, visibility, click-through, and position persistence.
- [src/main/features/session](src/main/features/session/README.md)：会话与项目操作、后台连接、订阅和恢复流程。
- [src/main/features/computer](src/main/features/computer/README.md)：电脑操作可信入口、本机后台连接和断线撤权。
- [src/main/features/daemon-autostart](src/main/features/daemon-autostart/README.md)：无窗口后台启动、系统常驻设置与默认回复语言初始化。
- [src/main/features/settings](src/main/features/settings/README.md)：桌面设置读写、输入校验和快照。
- [插件管理页面](src/renderer/src/components/desktop/plugin-page/plugins/README.md)通过 SDK 查询插件、预览与安装归档或市场插件、确认安装权限。
- [本机工作区](src/main/features/workspace/README.md)提供离线文件访问和 Git 审阅。
- 附件另存为通过原会话 SDK 下载，再交给 Chromium 保存。需要用系统关联程序打开时，由 [本机工作区](src/main/features/workspace/README.md) 核对原会话并临时落盘。
- [桌面窗口扩展](src/main/features/desktop-extensions/README.md)负责挂载插件页面、检查当前授权、导入起始页图片与保存偏好。
- `src/preload`: safe renderer-facing desktop API exposed as `window.desktop`.
- [src/renderer](src/renderer/README.md)：主窗口页面入口、镂空名称启动画面、主题恢复与就绪退场。
- [src/renderer/src/assets](src/renderer/src/assets/README.md)：全局样式入口、主题变量，以及按 Markdown、工作区、动效、便签和设置分类的样式。
- [src/shared](src/shared/README.md)：IPC 通道、业务类型与纯校验。
- [src/main/features/business-data](src/main/features/business-data/README.md)：桌面恢复文件、旧源确认与关闭前刷盘。
- [src/renderer/src/lib](src/renderer/src/lib/README.md)：跨页面辅助逻辑与异步恢复记录客户端。
- [src/renderer/src/components/appearance](src/renderer/src/components/appearance/README.md)：主题、字体、字号及外观偏好的读取、保存和应用。
- [src/renderer/src/components/desktop/tools/computer](src/renderer/src/components/desktop/tools/computer/README.md)：电脑操作的应用授权与目标选择。
- [src/document-preview](src/document-preview/README.md)：独立文档预览页面和预览外壳样式。
- [tests/computer-windows](./tests/computer-windows/README.md)：Windows Computer Use 的真实应用、窗口限域和输入验证。
- [resources/computer-windows](resources/computer-windows/README.md)：固定的 Cua 驱动分发清单和许可。

## Development

开发环境使用 Node.js 22.12 或更高版本。Electron 精确锁定为 45.2.1，以保持 Windows 通知接口和原生模块构建版本一致；锁文件中的 `node-abi` 同时更新到支持 Electron 45 的版本，供原生模块重建使用。

```bash
pnpm install
pnpm --filter @vykor/desktop dev
```

## C++ 原生模块

桌面应用依赖两份需要编译的 C++ 插件，不是纯 JavaScript 包：

- `node-pty`：在本机开真正的终端（伪终端）。
- `better-sqlite3`：本地 SQLite 数据库。

`pnpm install` 装完 JS 依赖后，`postinstall` 先通过 `install-electron` 下载并校验 Electron 运行时，再跑 `electron-builder install-app-deps`。后一步按 **Electron 自己的 Node 版本** 重编译这些插件。给普通 Node 装好的 `.node` 文件不能直接给 Electron 用。

Windows 上如果缺 Visual Studio 的 C++ 工具链，或没装 Spectre 缓解库，`node-pty` 会编译失败，整次 `pnpm install` 跟着失败。典型报错：

```text
MSB8040: Spectre-mitigated libraries are required
node-gyp failed to rebuild ...\node-pty
```

处理办法：

1. 打开 **Visual Studio Installer**，修改 VS 2022。
2. 在 **单个组件** 里勾选 **MSVC v143 - VS 2022 C++ x64/x86 Spectre 缓解库（最新）**。
3. 同时确保已安装 **使用 C++ 的桌面开发** 工作负载（含 Windows SDK、MSVC 编译器）。
4. 装完后在仓库根目录重新执行 `pnpm install`。

`better-sqlite3` 通常能编过；卡住的几乎都是 `node-pty`。没编成功之前，桌面里的内嵌终端无法启动。

## 安装包

日常验证用 `pnpm --filter @vykor/desktop build:unpack`（不解 NSIS）。为什么 production 依赖必须很瘦、以及 `pnpm build:win` 卡在搜索 node modules 时看什么，见 [docs/packaging.md](./docs/packaging.md)。

安装包不携带研究与写作、演示文稿等插件归档，这些插件通过市场或普通归档安装。历史构建残留的 `out/bundled-plugins` 也被排除。宿主文档功能所需的 `office-engine` 仍准备到 `out/office-engine`，并通过 `extraResources` 复制到安装包中。

## Checks

```bash
pnpm --filter @vykor/desktop typecheck
pnpm --filter @vykor/desktop lint
```

从仓库根目录运行 `pnpm --filter @rzx/client build`，再运行 `node apps/desktop/scripts/session-sidebar-smoke.mjs dev-handoff`，可在真实 Electron 应用和后台服务中验收跨会话交接。脚本使用临时 Git 项目、测试模型和独立用户数据，检查提交、独立工作副本、保存失败或丢失回执后的重试、目标审批以及双向导航。

## 独立 Web 会话列表

从仓库构建并启动 `web:build`、`web:start` 可在 `http://127.0.0.1:4311` 打开同一套会话列表组件。可信 CLI 为 Web 签发项目限权凭据。Desktop 使用自身窗口来源并向同一个 daemon 申领普通凭据。[启动与验证](../../docs/superpowers/plans/2026-12-01-desktop-daemon-direct-phase-1.md)
