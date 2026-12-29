# 桌面 UI 扩展第一批实施计划

> 已实现，2026-11-30。Windows 桌面安装及重启验收结果见下方实施记录。

**目标**　用户安装插件后，可以选择起始页图片或隔离脚本，打开跨页面的浮窗，以及在个性化设置里选择插件主题和应用内品牌。用户也能从本机直接导入起始页图片或动画。

**实现路径**　沿用插件安装记录，后台校验并提供目录和资源，Electron 主进程负责挂载身份及偏好。主窗口复用已有隔离文档基础，用独立消息通道承载客户端 SDK。桌面设置和主窗口组件负责绘制界面外框。

**技术与规格**　TypeScript、React、Electron、Vitest、仓库已有 sharp。执行前阅读[扩展设计第 4 至 15 节](../specs/2026-10-28-desktop-ui-extensions-design.md)和 [Desktop 设计规范](../../../apps/desktop/DESIGN.md)。

## 第一批契约

- `.vykor-plugin/plugin.json` 以 `components.desktop: "./ui/desktop.json"` 指向一份贡献文件。`schemaVersion: 1` 的 `slots` 按位置列出贡献。第一批可用位置为 `start.visual`、`shell.floating`、`appearance.theme`、`shell.brand`。会话读取、会话和工具面板、扩展设置入口与侧栏工作台按后续计划交付。目录诊断未开放的位置，保留同包可用位置及其他插件组件。
- 贡献 ID 在插件内全局唯一。后台目录条目带 `pluginId`、贡献 `id`、`placement`、安装范围、版本、包摘要、所需和已批准能力，以及资源 `resourceId`、MIME 和 SHA-256。Main 为当前连接补 `sourceKey`。宿主侧逻辑键用 `sourceKey / pluginId / contributionId`，其中 `contributionId` 来自条目的 `id`。页面内的挂载身份由 Main 分配，固定所属窗口、连接代次、插件版本与摘要、贡献 ID、位置和批准能力。第一批 `window` 绑定只提供窗口数据。
- HTML 挂载共享原 MCP Apps 每窗口八页预算和每页 16 MiB 限制，原 Apps 每会话四页规则继续由 Apps 检查。主进程按 `sourceKey / pluginId / contributionId` 保存独立偏好及布局，视图状态额外带版本，每插件持久视图状态合计最多 256 KiB。`sourceKey` 是 Main 为当前数据位置生成并保存的不透明标识。窗口实例与连接代次仅用于运行绑定。

```json
{
  "schemaVersion": 1,
  "slots": {
    "start.visual": [
      { "id": "cat", "title": "小猫", "image": "./ui/cat.webp", "cover": "./ui/cat.png" },
      { "id": "fox", "title": "像素狐狸", "html": "./ui/fox.html" }
    ],
    "shell.floating": [{ "id": "timer", "title": "计时器", "html": "./ui/timer.html" }],
    "appearance.theme": [{ "id": "warm", "title": "暖色", "colors": { "light": { "background": "#f6f0e7" } } }],
    "shell.brand": [{ "id": "studio", "title": "创作室", "name": "创作室", "image": "./ui/logo.png" }]
  }
}
```

## 1. 加载清单并汇入安装校验

**现有入口**　`packages/plugins/src/manifest/schema-v1.ts`、`manifest/validate.ts`、`loading/load-native-plugin.ts` 和 `installation/installer.ts`。沿用 `components/safe-files.ts` 的包内文件读取及安装快照摘要。

**实现落点**　`packages/plugin-contracts/src/manifest/desktop.ts` 定义 `DesktopContributionManifest` 及位置对应的条目字段。`packages/plugins/src/components/desktop.ts` 增加 `loadDesktopContributions(plugin)`，产出贡献、资源身份和带位置的诊断，把绝对路径留在后台。更新两包公开入口与所属目录说明。

- [x] 先补 `manifest/__test__/desktop.test.ts` 和 `components/__test__/desktop.test.ts`。覆盖上述四个位置、一个纯界面插件以及一个同时带 MCP Apps 的包。反例覆盖重复 ID、图片和 HTML 同时声明、越界或符号链接、无资源、错误版本和未知位置。验证合法的同包 Apps 仍可加载。
- [x] 让根清单接收单个 `components.desktop` 路径。解析是纯数据操作。只接受 PNG/WebP/GIF 与静态封面，品牌图片用 PNG/WebP。主题接受当前外观支持的 `background`、`foreground` 及现有 UI 和代码字体 ID。批次之外的已知位置报告当前宿主未开放。未知位置、错误结构及重复 ID 给出清单诊断。
- [x] 让安装预览、安装候选缓存和已安装加载共享一个读法。让现有安装预览对带 `components.desktop` 的包申请 `desktop:render`，批准后才呈现这些贡献。显式能力写入根清单 `permissions.desktop` 与对应条目的 `capabilities`，在安装记录中使用 `desktop:<能力名>`。Main 取条目声明、根清单和安装批准的交集。第一批示例只申请 `desktop:render`，窗口 SDK 基础方法仅对核验通过的挂载开放。现有 `components.apps` 和 `components.themes` 继续走各自的入口。带有已退役 UI 声明的插件整包拒绝加载。

## 2. 从后台读取精确目录和资源

**现有入口**　`packages/server/src/http/routes/service.ts`、`application/settings-api.ts`、`application/default-services/extensions/plugin-service.ts`、`packages/protocol/src/runtime/capabilities.ts` 以及 `apps/desktop/src/main/features/plugin/desktop-plugin-resource.ts`。

**实现落点**　`packages/protocol/src/extensions/desktop-contributions.ts` 放目录、资源和诊断的传输类型。`packages/server/src/application/default-services/extensions/desktop-contributions.ts` 负责选择安装赢家和校验快照。`DesktopPluginResource` 扩展下面两个读取方法，继续走 `DesktopPluginService` 已有 daemon 连接。

- [x] `desktopCatalog()` 对应 `GET /plugins/desktop`，返回安装记录版本 `revision`、可用于当前桌面的已安装贡献和诊断。`desktopResource({ pluginId, scope, resourceId, expectedPackageDigest })` 对应 `GET /plugins/:id/desktop/resources/:resourceId`，核对期望的安装包摘要并返回精确字节、MIME 和独立的资源 SHA-256。Main 挂载前按目录核对资源摘要。更新 `CURRENT_PROTOCOL_VERSION` 和现有协议契约、版本验收。查询使用已核对的安装快照，无需创建 Agent 或执行插件工具。
- [x] 资源读取重新检查启用状态、实际批准能力、安装范围及摘要和资源标识。从同一份元数据找资源再读取并比较字节摘要，页面可控路径不参与解析。安装变化期间拒绝继续提供旧快照。目录和响应只包含可公开的标识，文件绝对路径只留在后台。
- [x] 在 `extensions/__test__/desktop-contributions.test.ts` 覆盖启停、安装替换、撤权、范围碰撞、过期包摘要、安装替换时 HTML 字节相同、资源摘要错误和资源消失。在 `plugin/__test__/desktop-plugin-resource.test.ts` 核对真实 HTTP 参数和返回解码。沿现有插件安装入口构造夹具，验证通过同一路径预览、安装、列目录和精确读取。

## 3. 共享文档基础与窗口 SDK

**现有入口**　`apps/desktop/src/main/features/plugin-apps/{document-store,document-protocol,window-policy}.ts、apps/desktop/src/main/core/services/document-security.ts`、`features/main-window/window.ts`、`src/shared/{ipc-channels,desktop-api-contract}.ts`、`src/preload/desktop-api.ts`。

**实现落点**　`apps/desktop/src/main/features/desktop-extensions/{service,ipc,preferences}.ts` 和 Renderer `components/desktop/shell/desktop-extensions/{provider,frame}.tsx`。浏览器导出已移到独立包的 `packages/plugin-view/src/index.ts`，封装消息接口和类型。新增文件与测试随所属目录维护 README。

- [x] 从已有文档服务只抽出允许的窗口、实际子 frame、已核对 HTML 字节、导航和八页预算的共同检查。保留各自挂载记录、协议和 Apps 原策略，避免第二个 Electron 请求拦截器覆盖现有拦截。Main IPC 同时校验 sender 属于主窗口以及 senderFrame 为它的 mainFrame。Renderer 将扩展宿主放到 `routes/__root.tsx` 的路由内容旁，只在主窗口安装。
- [x] 有效挂载返回一次性文档 URL 与绑定 ID。Renderer 创建 `sandbox="allow-scripts"` 的 iframe，仅在确认实际 `contentWindow` 与一次性握手后交付独立 `MessagePort`。每条请求带 SDK 版本、请求 ID、方法及有限 JSON 参数。Main 对绑定、批准能力与连接代次复验，交付前再次丢弃已过期的响应。
- [x] 第一批 SDK 提供 `host.describe`、`context.read/subscribe`、`surface.read/subscribe`、`view.open/close`、`state.read/write`。窗口上下文包含主题、减少动态、页类别。区域输入包含尺寸、像素比例、可见性、稳定 seed。打开目标限定同插件且已开放的位置，仍通过宿主的打开入口。状态写入按版本和额度校验，Main 依照 `features/settings/desktop-preferences-storage.ts` 的临时文件加替换方式提交后再通知界面。
- [x] 在后台插件管理的成功写入路径，通过现有 `/events/stream` 发布一条全局 `plugin.desktop.changed` 失效通知，载荷只含安装记录 `revision`。Desktop 和 CLI 共用这些后台路径。Main 随 daemon 连接接入一次通知，收到后重新读取目录，忽略旧连接响应。窗口初次连接和重连都以新目录为准。发起宿主请求和投递异步结果前按当前安装记录版本复核，通知只负责让静置页面及时刷新。
- [x] 停用、卸载、撤权或切换来源时解除相应入口与挂载。新版本发布后，当前视图固定已经加载的字节，只有用户明确重载才换版本。旧挂载沿用原批准范围。原安装快照或授权失效时，先停止它的数据与动作。短暂断线仅保留无数据浮窗本地交互，新连接重新核对后才能访问宿主。本窗关闭销毁页面、通道和订阅。
- [x] 在 Main 与 Renderer 扩展目录 `__test__` 验证伪造 frame、跨窗口或跨插件、重复握手、旧代次回调、超预算、写入失败和撤权。运行既有 `document-store.test.ts`、`document-security.test.ts`，证明旧 Apps 的独立限制与复验仍有效。

## 4. 接到起始页、浮窗和个性化

- [x] **起始页**　改 `components/desktop/conversation-page/session/new-conversation-start.tsx` 的 `AoraAvatar` 区域和 `components/appearance/appearance-settings.tsx`。新增 Main `features/desktop-extensions/start-visual-assets.ts`，用原生文件选择和现有图像预检加 sharp 校验 MIME、尺寸与动画帧负载，按摘要复制资源并生成 PNG 首帧封面。只有资源与选择均保存成功才切换候选，失败保留旧选择。内置、插件造型、本机导入和隐藏共用选择器。HTML 只在区域可见时挂载，移开、切换或停用释放，窗口隐藏暂停，运行失败和不支持减少动效时用封面或内置静态默认。独立宠物维持各自窗口、偏好、动作和实例。
- [x] **全局浮窗**　在共享 Renderer 目录新增 `floating-layer.tsx`，由主窗口宿主持有状态。用户从个性化页的浮窗列表打开与选择是否在重启恢复，标题区提供键盘可操作的移动、缩放、收起、关闭。展开按当前区域与主题恢复，收起保留 iframe 但停数据推送。拖动或缩放完成后保存矩形，视口缩小时只收进显示范围。空白区域交还指针，宿主菜单与审批提示层级更高。重复打开定位现有实例。
- [x] **主题和品牌**　从相同目录发现候选。`components/appearance/appearance-provider.tsx` 使用现有颜色和字体解析，按内置基础、插件主题、个人覆盖计算。通过同一设置页显式选择，失效时用内置值和个人覆盖。`components/desktop/layout/main-layout/sidebar/sidebar.tsx` 的已有应用名和标志是第一批固定品牌位置，使用 Main 校验后的本机资源。安装名称、图标和签名留在系统层。
- [x] 在起始页和外观组件测试中核对切换、静态回退及主题覆盖顺序。通过 Main 和真实桌面核对导入后移动源文件、停用后选项失效和独立宠物偏好。浮窗测试覆盖跨路由同一实例、可见性、边界和恢复标记。设置页沿用已有控件。

## 5. 真实桌面验收与交付关口

- [x] 在 `apps/desktop/tests/plugin-apps-electron/desktop-extensions-check.ts` 增加用例，由现有真 Electron 任务运行。夹具包含图片候选、用 Canvas 绘制的狐狸、无会话数据的计时器、主题和品牌。将该场景接入 `test:plugin-apps-electron` 的现有运行器。测试只准备 ZIP 与隔离 daemon，加载生产主窗口、Router 和 preload，再经真实 ZIP 导入和用户入口打开页面。补到现有插件快速创建说明及模板。夹具不需要模型、账号或外部网络。
- [x] 安装后四个位置均可从桌面找到。选图片、选脚本、离开重进和切换减少动态均产生正确结果。计时器在起始页、对话、插件页和设置页之间保持实例，收起期间停推，关闭释放，重启只恢复被允许的浮窗。真实桌面通过 daemon 接口停用和卸载静置浮窗，验证 HTML 字节相同的升级也须明确重载。撤回批准、切换连接和迟到结果由后台、Main 和 Renderer 定向测试控制触发时机。独立宠物在同一桌面场景中核对，既有 MCP Apps 另跑原 Electron 验收。
- [x] 按改动范围运行定向测试与类型检查，最后核对文档和架构。命令通过后记录实际输出，第一批不以尚未开放的会话或工作台功能作为验收条件。

```powershell
pnpm --filter @vykor/plugin-contracts exec vitest run desktop.test.ts
pnpm --filter @vykor/plugins exec vitest run desktop.test.ts app-resources.test.ts installer.test.ts
pnpm --filter @vykor/server exec vitest run desktop-contributions.test.ts plugin-service.test.ts
pnpm --filter @vykor/desktop exec vitest run desktop-extensions desktop-plugin-resource.test.ts document-store.test.ts document-security.test.ts new-conversation-start.test.tsx appearance-reset.test.tsx
pnpm --filter @vykor/plugin-contracts check-types
pnpm --filter @vykor/plugins check-types
pnpm --filter @vykor/protocol check-types
pnpm --filter @vykor/server check-types
pnpm --filter @vykor/desktop typecheck
pnpm --filter @vykor/desktop test:plugin-apps-electron
pnpm check-docs
pnpm check:architecture
git diff --check
```

## 实施与验收记录

- **从哪里使用**　从「插件 → 添加 → 导入插件包」选择 ZIP，在权限预览中批准桌面扩展。安装后到「设置 → 外观」选起始页造型、主题、应用内品牌，或打开计时器。[示例声明](../../../skills/create-plugin/templates/desktop-visuals/.vykor-plugin/plugin.json)和[打包说明](../../../skills/create-plugin/templates/desktop-visuals/README.md)可以直接复用。
- **首次启动**　在隔离的数据目录启动真实 daemon 和 Windows Electron 主窗口。自动化为原生选择框提供临时文件路径，安装预览、批准、安装、设置保存和页面加载均走应用入口。已核对狐狸画像、Canvas 狐狸、减少动态时的静态封面、主题颜色及侧栏品牌。本机图片导入后移走原文件，起始页仍可显示。独立宠物的窗口及偏好保持一致。
- **跨页与重启**　在新对话、已有对话、插件和设置之间切换，确认仍是同一个计时器。验证键盘移动、收起和展开，以及插件通过 SDK 写入状态。退出应用并重新启动，只恢复勾选了「重启恢复」且仍打开的浮窗，并读回先前保存的状态。
- **升级和停用**　在浮窗打开时安装新版，即使 HTML 完全相同，原浮窗也先停止访问宿主。用户确认重载后才挂载新版本，并使用该版本自己的状态。后台停用、重新启用和卸载插件时，静置窗口内的候选及浮窗随之更新。通过设置接口关闭全局插件界面后，浮窗和入口消失，重新开启后可以再次打开。[Electron 验收用例](../../../apps/desktop/tests/plugin-apps-electron/desktop-extensions-check.ts)
- **审核修订**　补齐桌面扩展目录变更的持久事件登记，修正关闭窗口时的回调清理，以及权限撤回后又被授予时，早先的请求仍可能返回的问题。CLI 切换插件总开关或插件界面开关时，运行中的 daemon 通过同一事件通知窗口。离线仍可保存设置。切换连接、过期回包、并发授权检查和保存失败使用可控制返回顺序的[主进程测试](../../../apps/desktop/src/main/features/desktop-extensions/__test__/desktop-extensions.test.ts)验证。
- **复跑**　单跑本批桌面验收用 `pnpm --filter @vykor/desktop test:desktop-extensions-electron`。当前桌面客户端与 daemon 使用协议 v7。验收命令先构建匹配的客户端，再用同一个临时用户目录启动两次桌面。原 MCP Apps 验收也已通过。
- **仓库检查**　桌面三项类型检查、文档检查和架构检查通过。架构检查包括公开客户端接口、模块依赖、旧接口清理以及历史 UI 引用核对。
