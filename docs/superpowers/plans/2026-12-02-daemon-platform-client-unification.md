# Daemon 平台能力统一到 `@rzx/client` 的迁移计划

> 状态：目标边界和迁移顺序已确认。本文区分当前源码与待实施工作，完成状态以各批的验收结果为准。

**目标**　CLI、TUI、浏览器和 Electron 都用 `@rzx/client` 调用它们获准使用的 daemon 平台能力，逐批退役 `@vykor/daemon-admin` 和已有等权限直连入口的转发 IPC。Electron 管连接授权、操作系统能力和桌面产品；UI 管展示、交互和产品状态。

普通会话已完成的直连及历史验收见[普通会话收口记录](./2026-12-02-ordinary-session-completion.md)。本文作为后续迁移依据，替代旧方案里用独立管理包划分客户端能力的方向。

## 一、职责、凭据和调用路径

**换成 CLI 或浏览器，这条规则还需要成立吗？** 拿具体操作回答，按功能而非目录决定归属。

1. **daemon 管跨端成立的规则。** Agent 如何运行，谁可以读写哪些会话，后台配置和任务如何保存，工作区实际在哪里，操作是否已接收、已执行或待核对。这些结论由掌握实际记录和执行环境的 daemon 给出。后台工作区的事实以 Agent 实际使用的文件系统和环境为准，远端或 WSL 路径由该 daemon 核实。
2. **`@rzx/client` 提供 daemon 平台调用。** 按会话、文件、定时任务、配置等资源组织方法，负责 HTTP、SSE（持续推送事件的连接）、请求取消和 SDK 已有的身份及恢复处理。CLI、TUI、浏览器和 Electron 都用同一个包。请求用业务参数，`signal` 等传输选项在第二个参数，`libraryID`、`clientID` 继续由 SDK 绑定。Node 程序启动或探测本机 daemon 沿用同包的 `@rzx/client/service`。
3. **Electron 提供连接授权和原生实现。** 发现或启动本机 daemon，为可信顶层文档申领和撤销凭据，处理系统文件对话框、窗口、剪贴板、通知、系统打开，以及浏览器标签页和电脑输入等原生目标。插件需要原生能力时，daemon 定义接口、核对授权并派发请求，具体宿主执行并回传结果。
4. **产品逻辑由产品自己管理。** 搜索关键词、排序和分组、选中状态、编辑稿、窗口布局和外观留在 UI 或其本地存储；离线桌面便签、桌面草稿恢复、系统通知等需要本机保存或调用系统时由 Electron 管理。已进入 Agent 的输入、权限、任务和结果继续以 daemon 可核实的记录为准。

**统一 SDK，沿用现有凭据和访问规则。** 用户继续按现有方式连接，连接已有的读写权限继续可用。「先读后写」只描述开发顺序。各批使用同一套现有凭据，不增设读写分级、按接口授权或授权界面。

daemon 仍核对连接身份和资源范围。可信桌面主窗口复用普通会话的 SDK 连接，Main 在原有签发请求中声明该窗口需要具名的桌面平台操作，由 daemon 核对来源和客户端身份。实例凭据留在既有可信环境，插件和预览继续隔离。需要宿主确认的动作沿用现有确认流程。每个界面直连时一并删除纯转发 IPC。 [普通凭据校验](../../../packages/server/src/http/control/session-access.ts) · [桌面平台请求](../../../packages/server/src/http/control/desktop-platform-access.ts) · [可信桌面文档检查](../../../apps/desktop/src/main/core/ipc/trusted-sender.ts)

**每项操作一次切换。** 从实际调用入口接通当前 SDK 和 daemon 契约，同批删除已无调用的 IPC 注册、preload 桥接、类型、实现和测试夹具。使用同一套契约，不保留旧 API 别名、旧版本探测、协议不匹配时的自动回退或两套可选入口。等权限直连尚未成立时，保留当前唯一的生产调用，不同时接入第二条链路。连接恢复、漏掉事件后的补读、已发出操作的结果核对，以及本机离线操作按当前路径验收。已有用户数据如需搬迁，可在切换前显式迁移一次，发布后的页面和启动流程只认当前存储。

| 场景 | 目标链路 |
| --- | --- |
| 普通会话、会话文件、附件和普通审批 | 客户端 → `@rzx/client` → daemon；Desktop 只在连接和原生能力上调用宿主。 |
| 后台管理 | 可信桌面主窗口用当前会话的授权 → `@rzx/client` → daemon。CLI 等可信管理工具使用各自已有的授权。 |
| 原生能力 | daemon 发出已核权的具名请求 → 对应宿主核对真实窗口、设备或路径并执行 → daemon 记录结果。 |
| 纯界面和离线桌面功能 | UI 自己处理，或者通过具名 IPC 使用 Electron 的本机存储与系统功能。 |

目标调用形式延续现有资源式 API。下面的定时任务方法用于说明迁移目标，目前的可用接口以 [Client SDK](../../client-sdk.md) 为准。

```ts
import { VykorClient } from "@rzx/client"

const client = new VykorClient({ baseUrl, token: managementToken })
const tasks = await client.schedule.list({ status: "active" }, { signal })
if (tasks[0]) {
  const runs = await client.schedule.listRuns({ taskId: tasks[0].id }, { signal })
  console.log(runs)
}
```

计划中的资源方法复用现有请求、状态和事件契约，方法命名由该批的公开 API 契约测试固定。普通会话继续通过 `client.session` 调用，断线核对继续读取当前格式下已持久化的请求记录。

## 二、`main/features` 当前职责及目标归属

下表记录迁移前各目录的生产路径及目标。当前桌面路径见后面的逐入口复核。

| Main 目录 | 当前生产路径 | 目标归属 |
| --- | --- | --- |
| `activity` | 普通活动已直读。定时活动由界面经 Main 读状态和订阅，现有流也在会话删除时撤销原生绑定。 | 定时状态和事件由 daemon 提供给 SDK。界面切换订阅前先确保 Main 能收到撤销所需的事件，优先复用正在使用的连接。 [活动订阅](../../../apps/desktop/src/main/features/activity/session-deletion-subscription-service.ts) · [原生撤销接线](../../../apps/desktop/src/main/features/session/session-service.ts) |
| `attachment` | 上传、读取、预览和 Agent Read 图片已直连。迁移前 Main 处理系统打开、另存、临时文件及管理页的存储维护。 | 存储维护及另存为通过 SDK 直连，Chromium 保存下载。系统关联程序打开及其临时文件归工作区，独立附件目录已删除。 [本机工作区](../../../apps/desktop/src/main/features/workspace/README.md) · [附件操作](../../../apps/desktop/src/renderer/src/components/desktop/conversation-page/message/attachments/attachment-file-actions.tsx) |
| `browser` | Main 管实际标签页、导航、焦点和窗口生命周期，为 Agent 执行获准的浏览器动作。 | daemon 定义调用、核权并派发，Electron 核实现场标签页、执行并回传。内置浏览器界面及其窗口状态归桌面。 [浏览器宿主](../../../apps/desktop/src/main/features/browser/browser-agent-service.ts) |
| `business-data` | Main 保存恢复稿和批注，加载旧 renderer 存储并在根目录切换前收集当前窗口数据。 | 当前桌面草稿和批注由 Electron 或 UI 管，当前窗口刷盘属于本机维护。旧 renderer 存储采集随旧导入链退役。 [本机数据 IPC](../../../apps/desktop/src/main/features/business-data/ipc.ts) · [窗口刷盘](../../../apps/desktop/src/main/features/business-data/window-flush.ts) |
| `channels` | 渠道设置经 Main 接入、修改允许名单和查询登记，界面展示二维码。 | daemon 管登记状态、允许名单和运行生命周期，SDK 提供对应操作。二维码、提示去重和本机交互归桌面。 [渠道调用](../../../apps/desktop/src/renderer/src/components/desktop/settings-page/connections/connections-settings.tsx) |
| `clipboard` | 可信桌面页面通过 IPC 读写系统剪贴板。 | Electron 持有系统实现，UI 决定复制和粘贴的内容。 [剪贴板 IPC](../../../apps/desktop/src/main/features/clipboard/ipc.ts) |
| `computer` | Main 处理设备配对、窗口上下文及获准的电脑动作，包括系统输入、截图和释放控制。 | daemon 定义接口、核对审批、派发并记录结果。Electron 核实原窗口和设备，并执行现场动作。现有 Computer 提交入口随宿主保留。 [电脑 IPC](../../../apps/desktop/src/main/features/computer/ipc.ts) · [后台派发](../../../packages/server/src/application/computer-tools/computer-bridge.ts) |
| `daemon-autostart` | Desktop 发现并启动本机 daemon，关联安装、数据根目录及本机 Computer 配对。 | Electron 保留本机生命周期。已有的 Node 发现和启动机制继续通过 `@rzx/client/service` 供 CLI 或其他 Node 宿主复用。 [启动入口](../../../apps/desktop/src/main/features/daemon-autostart/README.md) |
| `desktop-extensions` | 工作台经 Main 取得目录、资源和修订。宿主快照还含当前连接、挂载和本机布局。 | 沿用 SDK 限权目录和资源。Electron 管隔离 HTML 挂载、修订核对和撤销，UI 管布局。按已确认的决定，`nativeComponent` 保持停用。 [扩展宿主](../../../apps/desktop/src/main/features/desktop-extensions/service.ts) |
| `git` | 界面经 Main 请求会话仓库状态和结构化改动。 | Agent 工作区的状态、结构化 diff、分支和 worktree 由 daemon 按实际仓库处理，SDK 提供结果。本机离线 Git 并入工作区入口，独立目录已删除。 [本机工作区入口](../../../apps/desktop/src/main/features/workspace/ipc.ts) · [会话 Git 查询](../../../apps/desktop/src/renderer/src/lib/git-changes-query.ts) |
| `image-preview` | Main 检查并显示本机图片。daemon 的附件链另有图片大小、帧数和格式检查。 | 先用相同样本核对语义，再复用重复的检查。离线预览、窗口和实际本机文件读取留 Electron。 [本机图片检查](../../../apps/desktop/src/main/features/image-preview/inspect-safe-image-layout.ts) · [共享图片检查](../../../packages/domain-contracts/src/attachments/image-layout.ts) |
| `main-window` | Main 建桌面主窗口并设置材质、颜色等外观。 | Electron 管窗口位置、外观和生命周期，当前系统能力不足时沿用本机显示行为。 [窗口外观](../../../apps/desktop/src/main/features/main-window/window-material.ts) |
| `mcp` | MCP 设置页经 Main 调后台配置，Main 打开系统授权页并跟踪窗口。 | daemon 管配置、连接、授权状态和回执，SDK 提供调用。系统打开及窗口关联留 Electron。 [MCP 入口](../../../apps/desktop/src/renderer/src/components/desktop/plugin-page/mcp/README.md) |
| `notes` | Main 从本机 Markdown 和索引提供离线便签，首次使用仍检查旧便签来源。 | 离线便签和当前导出由桌面产品持有。核对现存数据后撤掉旧位置的自动导入。 [便签服务](../../../apps/desktop/src/main/features/notes/note-service.ts) |
| `pet` | Main 开关桌宠窗口并持有桌宠设置。 | 属于 Electron 和桌面 UI。 [桌宠 IPC](../../../apps/desktop/src/main/features/pet/ipc.ts) |
| `plugin` | 插件和市场页通过 Main 安装、启停、配置、导入并更新来源。CLI 和 TUI 也有实际插件调用。 | 插件管理、安装及许可确认由工作台使用 SDK 直连。文件选择使用系统对话框，主进程的扩展图标读取并入桌面窗口扩展。独立插件目录已删除。 [插件入口](../../../apps/desktop/src/renderer/src/components/desktop/plugin-page/plugins/README.md) |
| `plugin-apps` | Main 挂载隔离的 MCP Apps 文档，关联窗口和会话，处理宿主确认、关闭和释放。 | daemon 管实例、业务授权、操作和回执。Electron 保留隔离文档及宿主确认。新浏览器宿主按其实际能力提供相同隔离边界。 [MCP Apps 宿主](../../../apps/desktop/src/main/features/plugin-apps/README.md) |
| `provider` | 设置页经 Main 修改供应商、检测连通性和设置默认模型。Main 有旧端点回落和部分写入自动重发。 | 模型、密钥、默认值和上游请求归 daemon，SDK 提供操作。删旧接口回落，写入只派发一次并按原目标核对。 [供应商调用](../../../apps/desktop/src/renderer/src/components/desktop/settings-page/providers/provider-settings-service.ts) · [默认模型调用](../../../apps/desktop/src/renderer/src/components/desktop/settings-page/providers/provider-defaults-service.ts) |
| `schedule` | 页面经 IPC 读状态、任务、历史和写入。 | daemon 持有计划、运行及未读记录，SDK 先迁读后迁写。界面决定打开详情时何时标为已读。 [定时调用](../../../apps/desktop/src/renderer/src/components/desktop/scheduled-page/scheduled-page.tsx) |
| `session` | 普通会话列表、消息、文件、运行和订阅已直连。Main 还处理发现、凭据、项目登记、窗口绑定和宿主审批。 | daemon 和 SDK 提供项目登记、工作区和非宿主规则。Main 管发现、凭据、窗口绑定及 Computer 等原生动作。删已无调用的纯转发。 [会话入口](../../../apps/desktop/src/main/features/session/README.md) |
| `settings` | Main 仍在本机检查和保存运行环境、模拟权限与隔离、写记忆设置、读配置导入基线。 | 凡依赖 Agent 数据或执行环境的规则迁 daemon，从 SDK 调用。选文件、通知、外观、默认打开方式、本机根目录切换和窗口重启留 Electron。 [环境](../../../apps/desktop/src/renderer/src/components/desktop/settings-page/runtime/runtime-settings.tsx) · [权限](../../../apps/desktop/src/main/features/settings/permission-settings-service.ts) · [记忆](../../../apps/desktop/src/main/features/settings/personalization-management-service.ts) · [配置导入导出](../../../apps/desktop/src/main/features/settings/configuration-settings-service.ts) |
| `skill` | 管理页经 Main 安装、更新和删除，Main 还过滤受管项目及旧 Documents 路径。 | 有效目录与共享可见性归 daemon，SDK 提供调用。删旧市场回落和旧目录过滤，保留当前读重连。 [技能调用](../../../apps/desktop/src/renderer/src/components/desktop/plugin-page/skills/skill-manager.tsx) |
| `terminal` | 页面经 Main 创建终端、输入和订阅。Main 有本机 Shell 探测与重发，进程和输出在 daemon。 | daemon 核实实际工作目录、Shell 和环境，SDK 提供终端请求和流。Electron 留本机选择器和窗口释放。 [终端宿主](../../../apps/desktop/src/main/features/terminal/terminal-service.ts) · [终端执行端](../../../packages/server/src/terminal/daemon-terminal-service.ts) |
| `tray` | Main 发系统通知、处理托盘操作。通知回复和普通审批已复用限权 SDK。 | 通知呈现和窗口定位归 Electron，回复、审批结果和会话状态归 daemon。 [通知动作](../../../apps/desktop/src/main/features/tray/notification-actions.ts) |
| `updater` | Main 检查桌面更新并安装。 | 保留 Electron 的更新及窗口反馈。 [更新 IPC](../../../apps/desktop/src/main/features/updater/ipc.ts) |
| `window-controls` | Main 操作实际窗口并处理系统打开链接等动作。 | 保留 Electron 现场核实和执行，UI 表达用户意图。 [窗口 IPC](../../../apps/desktop/src/main/features/window-controls/ipc.ts) |
| `workspace` | Main 提供本机选目录、文件树、读取、保存和系统打开。 | 离线入口留 Electron。会话文件仍按 Agent 实际工作区走 SDK，连接远端 daemon 时始终以远端工作区为准。 [本机工作区](../../../apps/desktop/src/main/features/workspace/README.md) |

### 当前桌面调用路径

- 可信主窗口直接请求 daemon。定时任务和历史及活动事件，项目登记与分支、会话 Git 审阅及独立工作目录清理，附件另存为与存储维护，终端列表、流、输入、调整尺寸和关闭，MCP 配置和授权状态、MCP Apps 目录、插件管理与市场、归档或 Git 安装、技能和飞书渠道，供应商、模型、偏好、配置导入导出、运行环境、审批摘要及撤销、个性化、用量和清理报告。Computer 发送恢复时，页面用原会话连接核对输入回执。系统通知打开会话时，页面也通过自己的 SDK 连接核对原库和会话。对应的普通转发 IPC 已删除。 [桌面平台请求](../../../packages/server/src/http/control/desktop-platform-access.ts)
- 页面调用 Main 完成实际的宿主步骤，包括本机配置文件读写、目录选择、用系统程序打开链接或附件、隔离挂载与现场审批、从系统密钥库读取环境后启动终端、Git 本机配置、维护重启和诊断包保存。Main 也独立观察会话删除，用于及时撤销 Browser、Computer 和应用的原生引用。
- 桌面专属或离线功能继续从本机工作。离线工作区和 Git 审阅、本机图片、便签与草稿、窗口和剪贴板、托盘、通知、桌宠、更新及开机启动。
- 指定项目的凭据只收到能确认归属的定时任务、运行、终端、审批和用量。更改项目根目录及全库维护要求覆盖全部项目的桌面凭据。 [项目及库范围核对](../../../packages/server/src/http/control/README.md)

### 按生产入口二次核对

- 本机 Nomi `main`（`e362a952`）已删除独立 `git`、`attachment` 和 `plugin` 目录。工作台本机 Git 仍经 Host。附件 SDK 使用 Host 提供的 fetch。另存为经 Chromium 下载，打开使用工作台预览或 Electron 内容窗口，附件工具栏没有系统关联程序打开入口。
- Vykor 的归档预览与确认、便携配置读取与应用、用量预算保存、Computer 会话的普通提问和工具审批，以及普通窗口显式导出旧草稿时的会话判定，均用工作台当前的同一 SDK 连接。配置 JSON 选择与保存、真实电脑动作确认，以及从已核实旧库或停写副本做恢复的受限窗口继续使用宿主入口。 [设置宿主](../../../apps/desktop/src/main/features/settings/README.md) · [权限路由](../../../packages/server/src/http/routes/permission.ts) · [旧草稿处理](../../../apps/desktop/src/main/features/business-data/README.md)
- 项目和任务环境的 Git 检测及提交身份由工作台直连 daemon。daemon 按登记项目、实际环境和当时读取的配置核对后保存。纯本机全局 Git 身份和未进入会话时的 Git 审阅可以离线使用。系统打开规则文件和附件仍由 Main 复核原窗口与本机目标后派发。附件另存为使用原会话 SDK 取字节并交 Chromium 下载。 [Git 设置](../../../apps/desktop/src/renderer/src/components/desktop/settings-page/general/README.md) · [工作区](../../../apps/desktop/src/main/features/workspace/README.md)
- 受管理运行的普通工具审批沿用会话 SDK，daemon 核对原回执、运行和会话库。断线后先读取原审批，再判断能否再次提交。原生 Computer 审批继续调用宿主。MCP Apps 从 daemon 已有准备响应读取模型可用状态，隔离文档和宿主确认继续使用原窗口绑定。 [权限路由](../../../packages/server/src/http/routes/permission.ts) · [MCP Apps 宿主](../../../apps/desktop/src/main/features/plugin-apps/README.md)
- 诊断页直连读取 daemon 状态、活动任务、运行环境和脱敏后的日志。受限窗口无法读取全库诊断。Main 报告本机版本及系统常驻状态、保存页面已生成的导出文件，并按原登记执行安全重启。 [诊断设置](../../../apps/desktop/src/renderer/src/components/desktop/settings-page/diagnostics/README.md)
- daemon 启动完成后执行已启用的自动清理，即使桌面没有打开。自动执行仅限能确认归属的规范会话库，同目录有其他库或链接时跳过，防止错用旧策略。手动清理仍走已有操作入口。 [维护服务](../../../packages/server/src/application/maintenance/README.md)
- Windows Electron 的安装、重启、会话与工作台验收已通过。工作台从真实菜单选插件包并直连安装。跟随会话的浮窗收到 Main 的空路由确认后显示无会话，返回对话后读取当前摘要。旧会话的读取授权随路由切换失效。 [Electron 验收入口](../../../apps/desktop/scripts/test-desktop-extensions-electron.mjs) · [会话记录验收](../../../apps/desktop/tests/plugin-apps-electron/session-records-check.ts)

### 随各功能删除的入口

- **无生产调用者的 Desktop 链路。** 默认会话权限模式 IPC、Provider 单独激活、设置的旧切库和旧记忆写入口、未挂载的旧运行环境编辑入口、插件的独立来源列表和旧设置页重载，以及插件归档预览、确认、取消的转发 IPC，已随各入口清理。当前权限页面、根目录切换、插件详情对话框和 TUI `/plugin reload` 仍有生产调用。 [会话 IPC](../../../apps/desktop/src/main/features/session/ipc.ts) · [设置 IPC](../../../apps/desktop/src/main/features/settings/ipc.ts) · [供应商设置](../../../apps/desktop/src/renderer/src/components/desktop/settings-page/providers/provider-settings.tsx) · [插件管理页面](../../../apps/desktop/src/renderer/src/components/desktop/plugin-page/plugins/plugin-manager.tsx) · [TUI 插件命令](../../../apps/frontend/src/hooks/commands/session-commands.ts)
- **旧 daemon 响应分支。** 删 Provider 遇到 `404/501` 后用设置和模型重新拼默认值、返回空验证列表等分支，以及技能市场遇到旧 `404` 后返回空值的分支。当前接口失败按实际错误返回。后台明确报告某个活动请求已撤销、已执行或已失效时，按当前结果处理。 [Provider 默认模型](../../../apps/desktop/src/renderer/src/components/desktop/settings-page/providers/provider-defaults-service.ts) · [技能市场](../../../apps/desktop/src/renderer/src/components/desktop/plugin-page/skills/skill-marketplace.tsx)
- **旧磁盘及浏览器存储。** 已核对草稿、活动游标、便签正文和当前数据根。普通启动读取当前存储，旧 `legacyRendererStorage` IPC、隐藏迁移窗口和旧指针兜底已退出启动。旧内容通过显式导出或数据根迁移处理。 [显式导出流程](../../../apps/desktop/src/main/features/business-data/README.md) · [便签入口](../../../apps/desktop/src/main/features/notes/README.md) · [daemon 登记读取](../../../packages/server/src/daemon-host/registered-daemon.ts) · [根目录维护](../../../apps/desktop/src/main/features/settings/maintenance-settings-service.ts)

## 三、实施顺序和每批通过条件

### 第 1 批　先迁定时任务读取

- [x] 状态、列表和运行历史已迁到 `@rzx/client` 的 [ScheduleResource](../../../packages/client/src/resources/schedule/schedule-resource.ts)。定时任务页通过获准的桌面连接直读 daemon，旧包方法和 Main 读取转发已删除。 [定时任务路由](../../../packages/server/src/http/routes/schedules.ts) · [定时页面](../../../apps/desktop/src/renderer/src/components/desktop/scheduled-page/scheduled-page.tsx)
- [ ] **实机验收待补**　在当前直连实现中，从运行中的 Desktop 切换数据根后重新打开定时任务页，确认旧库的任务和历史不再显示。桌面宿主独立观察会话删除并撤销原生引用，系统通知由宿主处理。

  Node 已通过真实 HTTP 和临时数据库验证读取及查询。初次迁移的 Electron 实机走了定时任务侧栏、状态、列表、历史、手动刷新和同库 daemon 重启。当前可信窗口直连 SDK 的页面回归覆盖换库、同库重连和首次读取会话库失败后手动重试。 [Node 回归](../../../tests/server-client/__test__/schedule-platform.test.ts) · [Desktop 页面回归](../../../apps/desktop/src/renderer/src/components/desktop/scheduled-page/__test__/scheduled-page.activity.test.tsx)

### 第 2 批　定时任务写入按操作切换

- [x] 标记已读、创建、编辑、暂停／恢复、删除和立即运行沿用第 1 批的管理连接。派发前固定原库、原任务和请求标识，daemon 将受理标识与运行一起持久化。同一标识只能触发一次。 [立即运行路由](../../../packages/server/src/http/routes/schedules.ts) · [定时运行服务](../../../packages/server/src/daemon/scheduled-task-service.ts)
- [x] **通过条件**　真实 HTTP 和 SQLite 验证丢回包、daemon 重启、原库核对、重复提交和过期编辑。到点运行与手动请求并行时，重叠策略继续生效。Desktop 页面和 daemon 流回归覆盖换页、重挂载、两个窗口和两个库中的同 ID 任务。只有明确未受理才允许重试原请求。待核对引用保存在当前 renderer 窗口内，同一窗口返回原库时可继续核对。 [HTTP 回归](../../../packages/server/src/http/__test__/schedule-write.test.ts) · [重叠回归](../../../packages/server/src/daemon/__test__/scheduled-task-service.test.ts) · [Desktop 回归](../../../apps/desktop/src/renderer/src/components/desktop/scheduled-page/__test__/scheduled-page.activity.test.tsx)

新建定时任务也固定原库、请求标识和提交内容。daemon 同一次数据库写入保存任务和回执，任务删除后回执仍可核对。页面在回包丢失、换页或同库重连后查询原请求。只有后台确认未受理，用户才能重试原提交。 [新建和保存入口](../../../apps/desktop/src/renderer/src/components/desktop/scheduled-page/scheduled-page.tsx) · [SDK 与真实后台回归](../../../tests/server-client/__test__/schedule-platform.test.ts)

### 第 3 批　按实际使用入口迁其余平台操作

每小批先确认真实调用者、现有 HTTP 接口、daemon 持有的记录和调用方已有的连接。优先复用后台接口，再切客户端、删除被替换的入口。只服务桌面产品的代码按职责留在 Electron 或界面。

| 顺序 | 真实入口及第一步 | 通过条件 |
| --- | --- | --- |
| 3A　运行环境、权限检查、记忆和配置 | 从实际设置页切入。daemon 提供当前配置、导入基线和实际 WSL 环境，在 Agent 执行端检查隔离可用性和路径规则，并核对改动后保存。Electron 选择和读写用户文件，处理桌面级重启。删除无生产调用的旧设置入口。 | Desktop 本机路径与 daemon 工作区不同，从实际页面和 CLI 核对执行环境、隔离及路径结果。导入不能用过时的基线覆盖并发修改，配置返回范围沿用当前规则。 |
| 3B　项目、Git 和终端 | 先让实际 daemon 判断项目是否可用、列出所在仓库的分支。核对会话 Git 界面所需的结构化 diff、暂存状态和未跟踪文件，再迁切换、创建分支及 worktree。终端通过 SDK，由执行端核实 Shell、环境和工作目录，去掉 Main 重复探测。 | 在 WSL、远端 daemon 和两个机器有同名路径时，项目、Git 和终端使用实际 Agent 工作区。创建或输入已发送但回包丢失时核对原目标或标记待核对，重连后不自动重发。本机离线浏览及本机 Git 可独立运行。 [项目与分支调用](../../../apps/desktop/src/main/features/session/session-operations.ts) |
| 3C　Provider、MCP、渠道、插件、技能及维护 | 按各页面、CLI 和 TUI 的实际调用迁入同包，一次切一个资源。Provider 写入改为单次派发并核对，删除旧端点回落和无用激活入口。MCP 系统浏览器、渠道二维码、插件文件选择及本机维护编排留桌面。附件存储等 daemon 管理方法随实际操作者迁移。 | 沿现有连接验证普通及管理凭据各自可用的能力。局部保存成功时用原目标重新读取并展示实际结果，旧响应分支已移除，已迁操作只有当前实现。 |
| 3D　工作台、扩展、活动和后台审批 | 工作台目录复用现有 SDK 限权接口，桌面只为挂载保留宿主快照。定时活动用同一后台范围读取和恢复订阅，界面直连时由 Main 自己可靠接收所需的会话删除事件。普通审批和 MCP Apps 后台操作复用现有核权及回执入口，隔离挂载与现场确认留宿主。 | 真浏览器可读获准目录、资源和活动。切换连接、替换插件、撤权及断线后，旧引用和待确认动作失效。会话删除会撤销原生绑定，插件和预览不获得宿主或实例凭据，内置原生能力按宿主提供情况启用。 |
| 3E　桌面历史存储 | 用现存数据核对草稿、便签和 daemon 根目录的位置。完成必要的一次性搬迁后，移除旧存储自动探测、读取和相应 IPC。 | 从桌面正常启动、首次开便签和切换数据根验证，只读写当前存储。现有内容可见，旧导入链和旧根指针不再参与启动，当前根目录迁移的异常恢复仍可用。 |

- **3A、3B。** 运行环境、权限、配置、记忆、项目管理、Git 和终端日常操作均由页面经 SDK 直连。启动终端会从本机密钥库读取环境并应用桌面 Shell 偏好。真实 HTTP 验证了换库或过期的配置基线会被拒绝、会话 Git diff 来自正确仓库。Windows PTY 与真实 WSL 项目终端已验收输入、读取和关闭。离线 Git 仍可在本机工作区使用。 [配置回归](../../../tests/server-client/__test__/portable-settings.test.ts) · [会话 Git 回归](../../../tests/server-client/__test__/session-git-review.test.ts)
- **3C。** Provider、MCP、渠道、插件、技能、附件存储和维护的工作台页面直连同一个 SDK。CLI 和 TUI 复用各自已有连接。Provider 和市场操作按原连接读回，MCP 系统授权页、插件文件选择和维护的本机步骤留在 Electron。
- **3D。** 可信工作台页面直读获准扩展目录、资源、修订和定时活动。Chrome 验证旧资源在修订变化后失效。Main 复核挂载和撤销，独立监听会话删除。真实 Electron 验收覆盖旧引用撤销、断线重新订阅和丢回执后只写入一次。MCP Apps 的模型可用状态、操作和回执由 daemon 管理，隔离挂载和宿主确认由 Main 执行。`nativeComponent` 保持停用。 [工作台资源](../../../packages/client/src/resources/extensions/README.md) · [宿主活动](../../../apps/desktop/src/main/features/activity/README.md)
- **3E。** 核对了当前会话库、七份便签和现有批注的存放位置。把明确属于当前会话库的 58 条已读位置和两项游标一次性搬到库专用键，复读确认后移除隐藏扫描窗口。普通启动只读当前恢复记录，显式根迁移冻结并刷新扫描收据。 [恢复回归](../../../apps/desktop/src/renderer/src/stores/desktop-session/__test__/business-data-hydration.test.ts) · [根迁移回归](../../../apps/desktop/src/main/features/settings/__test__/data-root-settings-migration.test.ts)

### 第 4 批　退役 `@vykor/daemon-admin`

- [x] 迁走的资源使用 SDK 的 `HttpTransport` 和浏览器可用的契约，Node 本机启动逻辑由 `@rzx/client/service` 提供。
- [x] 清理了旧包七个子入口、源码、根与应用依赖、锁文件、Electron 和 Turbo 构建入口。架构规则阻止旧包及其入口重新进入生产路径。
- [x] [公开 API 清单](../../../scripts/client-public-api-contract.json)、[构建限制](../../../packages/client/scripts/build.mjs)、[依赖规则](../../../scripts/architecture-policy.json)、[桌面工作区检查](../../../apps/desktop/scripts/verify-workspace-boundaries.mjs)和[公开 API 编译测试](../../../tests/client-public-api/)随资源更新。浏览器入口继续隔离 Node、Electron、服务端实现和凭据来源。
- [x] **通过条件**　生产代码与构建入口已无旧包依赖。`pnpm check:client-api`、`pnpm test:client-browser`、`pnpm --filter @rzx/client test:pack`、`pnpm check:architecture`、`pnpm check:retired-ui` 和 `pnpm check-docs` 通过。安装实际 SDK 和 CLI 发布包后，Node 经真实 daemon 跑通普通会话、定时读取、附件检查和维护读取。Chrome 使用从实际安装包构建的模块验证扩展目录、批准资源、订阅及撤销。

### 第 5 批　收原生边界里的真实重叠

- [x] 核对 Browser、Computer、MCP Apps、通知和图片预览的生产调用。Browser 结果、输入和截图上限复用 daemon 与宿主的共同契约，图片布局复用共享检测。Electron 保留窗口、标签、设备和文件的核对与执行，daemon 处理授权和结果。通知回复保存原会话库的核对引用，断线后核对原请求。
- [ ] **实机验收待补**　在当前附件路径中手动触发 Windows 保存对话框，并实启系统关联程序。Computer 的物理前台输入仍按需启用。浏览器版普通功能已通过浏览器入口，主机边界的撤销与重试继续由定向回归覆盖。

  真实 Windows 验证了 Browser、Computer 的原窗口绑定，以及离线 Electron 的文件和便签预览、保存、重载和系统打开。图片两端用同一组格式、超限和截断样本验证。目录选择和 OS 通知走宿主夹具，通知回复走真实 daemon HTTP。物理前台输入用例仍按需启用。 [图片检查](../../../packages/domain-contracts/src/attachments/image-layout.ts) · [通知 HTTP 回归](../../../tests/desktop-integration/__test__/notification-session-access.test.ts)

## 四、完成时如何复核

为每批记录实际入口、持有状态的模块、使用的凭据、可核实结果和仍有生产调用的 IPC。先从真实 CLI、浏览器或桌面页面跑通操作，再看依赖图和源码引用，分开记录 **SDK 已统一、规则已归位、页面已直连、旧入口已退役** 四项结果。

每批核对正常入口、无权限、目标改变和有副作用时的丢回包。发现混用本机与后台数据、授权扩大、写入重放或旧引用复活时先修订，再跑对应回归。用源码引用和当前入口验证旧链已删除。剩余 IPC 逐条说明由哪个界面调用，以及 Main 当时持有的连接、窗口、本机文件或设备。
