# Vykor 普通会话直连 daemon 的迁移方案

> 后续平台与管理能力的迁移以[统一到 `@rzx/client` 的计划](../plans/2026-12-02-daemon-platform-client-unification.md)为准。本文保留普通会话的实施范围与历史决定。

> 普通会话全面直连、支持独立 Web、SDK 采用 OpenCode API 风格的方向已确认。实施范围见[侧栏](../plans/2026-12-01-desktop-daemon-direct-phase-1.md)、[会话读取](../plans/2026-12-01-desktop-daemon-direct-phase-2.md)和[普通会话写入](../plans/2026-12-01-desktop-daemon-direct-phase-3.md)。[阶段 4A](../plans/2026-12-01-desktop-daemon-direct-phase-4a.md)拆分可信窗口绑定，[阶段 4B](../plans/2026-12-01-desktop-daemon-direct-phase-4b.md)迁移获准扩展的目录、资源和修订通知，[阶段 4C](../plans/2026-12-01-desktop-daemon-direct-phase-4c.md)把普通聊天加载、恢复和生成图片交给限权 SDK。[阶段 4D](../plans/2026-12-01-desktop-daemon-direct-phase-4d.md)记录剩余普通操作、活动摘要、辅助读取与旧 IPC 退役。

**2026-12-02 收口完成。** 普通附件的上传、草稿结果核对、图片及文档预览已接入页面的限权 SDK；Main 保留系统打开、另存、临时落盘及显式存储管理。旧普通附件 IPC、preload 方法和上传事件中继已移除，验收与限制见 [附件直连记录](../plans/2026-12-02-attachment-direct.md)。Read 工具图片已接入同一限权 SDK，对应 Main 文件代理、IPC、preload 和合约已退役，见 [Read 图片直连记录](../plans/2026-12-02-read-tool-image-direct.md)。临时会话、侧聊、Agent 详情和其余普通操作的独立 Web 实现及最终验收统一记录在[普通会话最终收口](../plans/2026-12-02-ordinary-session-completion.md)。

**当前调用链。** Web 与 Desktop 的普通会话均由页面经 `@rzx/client` 请求 daemon，包括列表、会话文件、创建、消息及编辑、实时订阅、排队、停止、普通审批、附件、图片、分支、配置、目标和工作流。主聊天、临时聊天和侧聊复用普通正文；Agent 详情携带真实父会话和任务 ID，只读。Main 的会话绑定只供原生宿主核实当前文档与会话，绑定失败不接管普通数据请求。

**临时会话与恢复。** 普通写权限描述提供库身份 `libraryID` 和当前内存归属 `clientID`。临时创建、状态和销毁由 SDK 内部携带原身份与原 ID，业务调用不手工传 `libraryID` 或 `clientID`；daemon 重启或原归属结束后，旧请求不能在新归属里重新建一个空会话。同一客户端先签新凭据再撤旧；最后有效凭据撤销或到期才清理临时树，断网不销毁。临时草稿与待核对请求只在本页内存，同 token 多页共享服务端授权客户端；显式关闭仅处理本页持有的 ID。持久副作用请求在发出前保存原 ID 和内容，结果不明先核对，不能改成新 ID 自动重试。

**Read 图片调用链。** 页面从原会话视图取得读取范围，以会话、消息、片段三个 ID 调用 `client.session.messagePartImage(...)`。daemon 先核对普通凭据与 Agent／侧聊归属，再查询实际成功的 Read 记录，从记录保存的宿主路径读取并检查图片；返回前复核授权、记录和当前路径所指的文件。展示路径不成为读取参数，也不开放任意文件接口。来源可能是 Agent 工作区或已授权附件缓存，均由 daemon 的实际记录决定。

缩略图和大图共用现有缓存，生命周期属于原会话视图。折叠工具详情不关闭仍有效的大图；切换、重开、断流、换连接和撤权使旧来源、迟到回包及临时 URL 失效。普通 Web 可查看、缩放和下载；Desktop 批注继续核对原聊天归属。旧版 daemon 仅停用不支持的图片操作，不影响已有会话读取，也不回退 Main。Read 记录未保存原始图片摘要，因此只能核实当前文件与读取期间的变化，不能证明请求前的同长度文件替换。

附件图片的用户名称取自 daemon 已核实的附件引用。旧结果按原读取范围查询已有元信息，并核对类型、长度、缓存路径摘要和实际字节摘要；不能核实时使用中性名称。名称只属于当次读取，不写回保留的来源作为下次默认值，内部缓存路径不进入批注草稿。元信息的明确 401 会使本次读取失败。图片异步编码后、复制或下载派发前再核对原查看器、图片和读权；已经派发给系统的动作不能撤回，迟到提示不进入新视图。

最终交付是同一套聊天界面在普通浏览器和 Desktop 中运行。只启动 daemon（运行 Agent 并保存会话的后台进程），用户就能新建或继续会话、发送消息、看流式回复、处理普通审批、停止运行并查看会话文件。打开 Electron 后，同一会话可以使用用户授权的嵌入浏览器、电脑控制和本机文件操作。

**首个里程碑覆盖阶段 1 和 2。** 不启动 Electron，在浏览器打开现有侧栏，选择一个真实会话，预览该会话工作区的文件，并实时看到 CLI 在该会话发消息产生的回复。用这个场景先验证会话身份、读权限和断线恢复，再迁移有副作用的写入。

## 迁移基线与目标分工

迁移前，Desktop 的聊天请求从渲染页面经 preload（向页面提供桌面方法的预加载脚本）和 IPC（进程间通信）进入 Electron Main。Main 发现或启动 daemon，核对协议和数据目录，持有实例凭据，使用公开 SDK 请求 daemon。CLI 和 TUI 已直接使用这套 SDK。[Desktop 连接服务](../../../apps/desktop/src/main/features/session/daemon-connection-service.ts) · [CLI 入口](../../../apps/cli/src/print-session.ts) · [TUI 入口](../../../apps/frontend/src/hooks/useServerSync.ts)

| 能力 | 今天的关键工作 | 目标调用链与状态归属 |
| --- | --- | --- |
| 会话列表、搜索、首屏 | 列表 IPC 将结果分为活动与归档，补桌面分类。首屏另从 `bootstrap()` 聚合会话、项目、模型及本机目录信息。 | 页面 → SDK → daemon。daemon 给出可核实的会话及工作区事实，界面排序、分组。宿主单独提供本机信息。[当前首屏](../../../apps/desktop/src/renderer/src/stores/desktop-session/bootstrap-actions.ts) · [列表与聚合](../../../apps/desktop/src/main/features/session/session-service.ts) |
| 会话文件 | 文件面板传本机根路径给 Main。daemon 已有按会话列目录、查询文件信息和读取文本的 API。 | 页面 → SDK → daemon → Agent 的实际执行环境。请求只带会话 ID 和相对路径。daemon 根据会话选择工作目录或 Git worktree（独立工作目录），处理 WSL 路径、读取策略和链接边界。[文件面板](../../../apps/desktop/src/renderer/src/components/desktop/tools/files/files-tool.tsx) · [文件 SDK](../../../packages/client/src/resources/files/files-resource.ts) · [执行根解析](../../../packages/server/src/runtime/session-execution-environment.ts) |
| 普通消息与运行控制 | 页面保存待发送记录。Main 分派普通发送、电脑操作或插件上下文，daemon 保存输入和 Run（一次执行）。新建会话还可能由 Main 分配目录或创建 worktree。 | 可信主页面 → SDK → daemon。daemon 负责创建、受理、排队、审批与运行结果。页面保存草稿、原请求 ID 和待核对状态。插件请求原生能力时，由 daemon 核对授权并派发给具备该能力的宿主。[发送入口](../../../apps/desktop/src/main/features/session/ipc.ts) · [创建与目录分配](../../../apps/desktop/src/main/features/session/session-operations.ts) |
| 会话事件 | 旧 Main 逐窗口转发聊天更新，页面确认投递并请求重新同步。 | 页面直接取快照并接 SSE（持续接收后台事件的 HTTP 连接）。daemon 保存权威状态，SDK 合并变化，界面控制刷新频率。需要原生能力的消费者独立核对窗口绑定。[SDK 恢复流程](../../../packages/client/src/state/sync.ts) |
| 管理与本机操作 | 设置、凭据和维护由 Main 通过内部资源访问。本机选目录、浏览、文档预览、保存及系统打开由 Main 核实路径。 | 可信管理入口 → Main 或 CLI → 管理接口。Desktop 本机文件入口 → 具名 IPC → Main，即使 daemon 离线仍可使用。独立 Web 的会话文件始终从 daemon 读取。[现行 SDK 资源](../../../packages/client/src/resources/README.md) · [本机工作区服务](../../../apps/desktop/src/main/features/workspace/README.md) |

两个相似的 IPC 展示了迁移边界。会话改名只校验 ID 和标题，调用 `client.sessions.update` 并转换返回值，可以删除这层转发。读取消息片段还会在读取生成图片前后检查窗口的会话绑定。迁移这个接口时，daemon 要先核实图片属于该会话，页面切换后也要丢弃旧结果。[会话改名](../../../apps/desktop/src/main/features/session/session-operations.ts) · [消息片段与图片绑定](../../../apps/desktop/src/main/features/session/session-service.ts)

| 选择 | 能删掉的代码 | 页面接手的工作与取舍 |
| --- | --- | --- |
| 维持 Main 代理 | 无。可以单独修正会话文件的读取来源。 | 页面继续消费桌面类型和事件，依赖 Electron 才能聊天。 |
| 部分直连 | 已切换功能可绕开 preload 和主进程代理，验收及回退期结束后再删对应代码。 | 页面接手列表、文件读取和订阅，Desktop 过渡期仍可用旧入口。 |
| 普通会话全面直连（目标） | 普通会话代理、逐窗口事件转发和投递 ACK。 | Web 和 Desktop 共用查询、订阅、草稿与恢复逻辑。daemon 承担授权和去重，Main 只承担仍需宿主的职责。 |

## 目标 SDK 与最小用例

用户从侧栏选中 `sessionID`，视图提供可取消的 `signal`，提交回调收到的 `inputID` 已写入草稿。下面是目标 SDK 的写法。构造函数沿用 Vykor 的现有入口，资源名、对象参数和末尾的 HTTP 请求选项采用 OpenCode 风格。[OpenCode 官方 JS client](https://opencode.ai/docs/build/client/) · [Vykor 当前 SDK](../../client-sdk.md)

```ts
import { VykorClient } from "@rzx/client"

const client = new VykorClient({ baseUrl, token })
composer.onSubmit(({ inputID, text }) => client.session.prompt({ sessionID, inputID, text }))
for await (const view of client.session.subscribe({ sessionID, signal })) {
  renderConversation(view.messages)
}
```

- **列表与文件。** 侧栏加载时调用 `client.session.list({ limit: 20 }, { signal })`。用户点开文件时，预览面板单独调用 `client.file.readText({ sessionID, path }, { signal })`。文件缺失或拒读只影响该面板。
- **发送。** 脚本可只传 `{ sessionID, text }`，SDK 自动生成输入 ID。聊天界面传入草稿里保存的 ID，以便刷新后继续核对。`prompt` 返回受理回执，排队中的输入可能还没有 Run ID。需要最终结果的脚本在拿到 Run ID 后调用已有的 `waitForRun`。[发送与回执](../../../packages/client/src/resources/session/session-resource.ts) · [等待指定运行](../../../packages/client/src/state/wait-for-run.ts)
- **观察。** OpenCode 的 `event.subscribe()` 提供实时事件。Vykor 的目标方法 `session.subscribe()` 把现有 `syncEvents` 的结果整理成可显示的会话视图。SDK 已负责快照、游标（最后已应用的事件位置）和断线恢复。切换会话时用 `AbortSignal` 取消旧视图，已受理的运行继续执行。[OpenCode 事件语义](https://opencode.ai/docs/build/client/#stream-events) · [同步流程](../../../packages/client/src/state/sync.ts) · [现有消息选择函数](../../../packages/client/src/state/selectors.ts)

新签名随使用它的界面逐批增加。列表和搜索转调现有 `sessions`，文件预览转调 `files`，迁到发送时才接入 `sessions.create/admitPrompt`。现有 CLI、TUI 和 SDK 用户继续使用原方法。两套调用写法共用同一套传输、错误类型和去重判定。

## 连接、权限与原生能力

OpenCode 在指定提交中只向页面交付本机后台 URL。Electron 对来自可信顶层页面、发往当前后台精确来源且尚无鉴权头的请求补 Basic 凭据。子页面、没有 frame 的请求及其他端口均不获补头。这能在 Desktop 隐藏凭据；独立 Web 仍需要授权，普通与管理操作也需要后台逐项区分。Vykor 统一由 daemon 签发和核验普通凭据。[OpenCode 端点与凭据](https://github.com/anomalyco/opencode/blob/797fa27bc5227867fc32273fc0547d7d268a3136/packages/desktop/src/main/service/sidecar-credentials.ts#L21-L38) · [主进程请求筛选](https://github.com/anomalyco/opencode/blob/797fa27bc5227867fc32273fc0547d7d268a3136/packages/desktop/src/main/windows/security.ts#L95-L126)

- **迁移前的边界。** 健康和能力探测可匿名。配置实例 Bearer 令牌后，多种管理接口与会话接口接受同一令牌；未配置令牌时，本机普通 HTTP 鉴权会放行。浏览器跨域访问受 CORS（服务端允许的网页来源）限制，默认列表为空，仅接受明确列出的 HTTP(S) 来源。桌面正式页通过本地文件加载，其 CSP（页面安全策略）默认只允许连接自身。[daemon 鉴权](../../../packages/server/src/http/server.ts) · [来源校验](../../../packages/server/src/http/support.ts) · [页面策略](../../../apps/desktop/src/renderer/index.html)
- **取得普通凭据。** 建议首版由可信 CLI 向 daemon 申领短期凭据，用户在可信 Web 页输入地址和凭据。Desktop 由 Main 向核实过的主窗口顶层文档交付同类凭据。SDK 复用现有 `fetch` 鉴权头发 HTTP 请求和订阅事件。令牌只放内存，过期或刷新后重新授权。一次性配对码可等需要免手工输入时再加。[已有浏览器连接示例](../../../apps/client-docs/examples/browser/connect.ts) · [连接参数约定](../../remote-attach.md)
- **授权范围。** 首批凭据只读获准项目中的会话。daemon 校验操作、会话及所属的文件、图片、附件和事件，到期或撤权就关闭已有流。阶段 3 才开放普通写入和审批，创建或派生会话也须核对工作目录。全局设置、实例凭据、维护和授予新目录留给可信管理入口。Desktop 按实际窗口、顶层文档及来源核验凭据和管理 IPC 的调用者。插件与网页预览沿用隔离来源和沙箱，子页面及宠物窗口无权取得主页面凭据或调用管理接口。[现行 SDK 资源](../../../packages/client/src/resources/README.md) · [preload](../../../apps/desktop/src/preload/index.ts) · [插件文档隔离](../../../apps/desktop/src/main/features/plugin-apps/document-security.ts)
- **重连与切换。** daemon 需在已鉴权的连接上提供可跨重启核实的会话库身份。现有 SDK 会缓存握手结果，地址及令牌也固定在客户端实例上。端点或令牌变更、daemon 重启或无法确认原实例时，结束旧订阅，重新建客户端并握手。同库才可核对原输入，订阅用新快照恢复。每个窗口独立丢弃旧视图的迟到回包，导航或销毁时撤销文档授权。[HTTP 握手](../../../packages/client/src/transport/http-transport.ts) · [订阅的取消与代次](../../../packages/client/src/state/session-sync-controller.ts)

## 有限 UI 扩展与原生能力

**普通会话由可信主页面直连。插件需要原生能力时，由 daemon 定义能力接口、核对授权并派发请求，具体宿主提供实现。** 现有三批 Desktop 已有主题、起始页、浮窗、会话视图、按钮、设置和侧栏工作台。它们的桌面验收与独立 Web 的迁移进度分别记录。在普通聊天首先跑通后，Web 可按实际支持的界面位置复用同一份 `components.desktop` 清单、隔离 HTML 和插件 SDK。[有限客户端 UI 扩展设计与三批验收](./2026-10-28-desktop-ui-extensions-design.md)

**2026-12-01 合并说明。** 本次合并保留远程新增的输入框三个位置、`component` 声明、组件代码及资源校验，并接入目录格式版本 2。用户已确认本轮停用在可信主页面直接执行第三方 React 组件；现有 `targetId` 按钮仍可打开隔离 iframe 视图。组件的隔离执行方案另行确认。声明有效、安装批准或读取到模块字节，都不表示插件获准继承主页面权限。[输入框扩展范围](./2026-12-01-composer-slots.md)

| 从哪里发起 | 目标调用链 | 谁持有状态、谁能决定结果 |
| --- | --- | --- |
| 插件显示界面或操作草稿 | 主题、品牌和图片由可信主页面绘制。脚本在隔离 iframe（嵌入页面）中，经 `@vykor/plugins/desktop-sdk` 和专属消息通道请求界面宿主打开自己的视图、定位消息或插入草稿。 | 界面宿主是承载该页面的 Web 或 Desktop 客户端，掌握当前挂载、可见性和草稿。侧栏 `main.page` 即使从聊天打开也只有窗口上下文。`composer.insert` 经用户确认只追加草稿，发送仍由用户从普通聊天入口发起。[插件 SDK](../../../packages/plugins/src/desktop-sdk.ts) · [侧栏工作台示例](../../../examples/plugins/sidebar-workbench/README.md) |
| 插件读取会话 | iframe 请求绑定会话的摘要、分页消息或指定工具详情。可信主页面通过 `@rzx/client` 取得获准会话的数据，界面宿主复用同一快照及事件流，按当前视图的权限筛出可见字段。插件订阅只收到内容变更通知和游标。 | daemon 核验当前连接的会话访问权，依据安装记录给出该贡献已获批的能力。宿主把两者与当前挂载的会话、版本和可见性逐次核对。会话页固定原会话，只有声明跟随的浮窗随当前会话切换。插件没有主页面令牌、原始快照或自己的 daemon 事件流。[会话权限与字段筛选](../../../apps/desktop/src/main/features/desktop-extensions/session-access.ts) · [绑定与切换](../../../apps/desktop/src/main/features/desktop-extensions/window-sessions.ts) |
| 插件工具需要操作原生浏览器或电脑 | 通过获准的 Agent 工具或业务 App 向 daemon 提交请求。daemon 核对插件、会话、本次运行及绑定的宿主。需要宿主定位现场目标时，可先发准备请求，等目标和所需批准核实后才允许执行实际动作。 | 宿主复核当前窗口、标签页或设备及本机许可，按原连接和请求 ID 回报结果。daemon 决定这份结果能否完成原操作。没有可用宿主就停该动作。显示插件页面不会启用同包工具。[本轮插件工具权限](../../plugin-capability-invocation-design.md) · [电脑派发复核](../../../packages/server/src/application/computer-tools/computer-bridge.ts) |

当前 Browser 和 Computer 各支持一个本机私有宿主连接。Browser 可先让宿主确认实际标签页和站点，再回 daemon 请求批准。Computer 在私有提交入口把宿主连接绑定到指定会话、输入和 Run，只有受信宿主能回复电脑审批。接入 Desktop 不会给正在进行的普通 Run 追加权限。其他宿主要实现相同的受信接入、目标复核和断开撤权才能承接动作。[浏览器派发与审批](../../../packages/server/src/application/browser-tools/browser-bridge.ts) · [电脑提交入口](../../../packages/server/src/http/routes/computer-host.ts) · [审批回复核验](../../../packages/server/src/permissions/permission-broker.ts)

**目录和资源。** 获授 `readDesktopExtensions` 的普通凭据可通过公开 SDK 读取目录、指定目录修订下的资源和专用通知。Desktop Main 使用当前可信窗口文档的普通凭据；CLI 可为普通浏览器签发同类凭据。daemon 沿用安装来源、包摘要和资源 ID 核验，并在回包前再次检查凭据及安装修订。安装、卸载和修改授权留在管理入口。接入 Web 插件页面时仍需隔离来源、限制网络并核对实际挂载文档。[daemon 目录与资源核验](../../../packages/server/src/application/default-services/extensions/desktop-contributions.ts) · [Desktop 读取入口](../../../apps/desktop/src/main/features/desktop-extensions/runtime.ts)

**聊天订阅与宿主绑定分开。** 普通聊天的快照、消息片段和事件由页面经 SDK 向 daemon 读取；Main 保留原生能力所需、可取消的现有窗口绑定。现有 Main 限权订阅按下述条件迁移，不因保留组件声明而扩大用途。

**退役旧订阅有两个条件。**

- **会话仍可授权读取。** 现有 `primarySession` 和 `onPrimaryUpdate` 只向扩展提供该窗口已同步的主会话。SDK 断流时会携带旧快照发出 `reconnecting`；主界面可显示旧消息和断线提示，扩展宿主须立即停止会话读取与通知，取消待返回的工具详情、分页和草稿确认。重新核实当前文档、权限并取得新快照后，才创建新绑定。每个窗口或 Web 标签独立处理。[当前接线](../../../apps/desktop/src/main/features/desktop-extensions/runtime.ts) · [主会话失效处理](../../../apps/desktop/src/main/features/session/window-session-bindings.ts)
- **目录撤权能送达。** 阶段 4B 已移除 `activitySubscriptions.onDesktopCatalog`。daemon 的专用通知先报告当前修订，再交付变化。断开时立即暂停旧目录授权，重连要重新核实目录。旧读取和待确认动作随原连接或当时的修订失效。阶段 4D 后，普通会话摘要经限权 SDK 订阅；Main 的全局活动流只保留定时运行摘要与原生引用清理。[事件范围验收](../../../packages/server/src/http/__test__/desktop-plugin-events.test.ts) · [Desktop 修订核验](../../../apps/desktop/src/main/features/desktop-extensions/service.ts)

## 分阶段实施与回退

各批用真实入口验证，可以模拟模型、切断连接或丢弃回包。**回退只改变传输。** 对已迁入限权模式的会话，IPC 必须以同一普通身份向 daemon 请求，或由 daemon 施加完全相同的项目、操作和有效期限制。原有 Main 代理使用实例凭据，不能直接作为这些请求的回退。权限被拒、过期、撤销或旧版本无法保证同等权限时，停用相应操作；Desktop 的本机离线入口仍可用。[旧列表和启动聚合](../../../apps/desktop/src/main/features/session/session-service.ts)

### 阶段 1 · 限权连接与会话列表

实际调用链、启动命令和验证状态见[阶段一实施记录](../plans/2026-12-01-desktop-daemon-direct-phase-1.md)。

**交付**　Web 和 Desktop 共用现有侧栏。首屏只查一次列表，局部刷新复用同一方法，搜索走已有搜索接口。拆开 `bootstrap()` 中的会话、项目和本机信息。Web 只读启动跳过桌面草稿恢复，Desktop 保留离线外壳和旧草稿。独立 Web 使用稳定的可信 HTTP(S) 页面地址，可由固定端口的 daemon 同源提供。若连接自动发现的动态端口，草稿继续归属同一网页来源。安装版应给离线外壳一个可精确校验的应用来源，单独允许该来源访问指定 daemon，保留对 `null` 来源的拒绝。切换来源前迁回旧草稿和待核对记录。[首屏入口](../../../apps/desktop/src/renderer/src/stores/desktop-session/bootstrap-actions.ts) · [本机 daemon 启动](../../../apps/cli/src/ensure-daemon.ts)

**验收**　普通浏览器、开发版和安装版 Desktop 均能用限权凭据列会话。保留 400 条上限、内存会话过滤、活动与归档排序、项目隐藏规则。跨域预检允许 SDK 的鉴权头和协议头，正式主页面只连接指定 daemon。匿名或越权读会话、普通凭据调用管理接口、插件或预览领取凭据均被拒。daemon 离线时 Desktop 从冷启动仍能选目录、浏览和预览本机文件。

**回退**　仅在 daemon 仍按原普通身份筛选结果时，Desktop 才可经 IPC 取列表和搜索结果。用含 A、B 两个项目的库验收：只授权 A，直连和回退都应先限定 A，再排序、截取 400 条或返回搜索匹配。首屏所需项目名称和分组从已授权的只读数据取得；普通页面不可借原 `bootstrap()` 读取管理项目目录。Web 缺少限权能力时提示所需版本。

本阶段 Web 只需内置侧栏即可验收。插件目录不可用时，普通会话列表仍应可用。已有 Desktop 扩展继续走已验收的入口。

### 阶段 2 · 先迁会话文件，再迁实时订阅

| 可独立交付 | 通过条件 | 回退 |
| --- | --- | --- |
| **文件树和文本预览**接已有文件 API，传会话 ID 和相对路径。[文件路由](../../../packages/server/src/http/routes/session-files.ts) | 项目根与 worktree 各放一份同名文件，预览显示 Agent 使用的那份。覆盖 WSL、越界链接、拒读、截断、切会话时迟到的响应。 | 停用会话预览并显示原因，用户仍可显式打开本机浏览。 |
| **实时订阅**由 SDK 取快照、接事件和恢复，页面可合并连续文本刷新。[现有同步流程](../../client-sync-flow.md) | CLI 在该会话发消息，两个网页标签和 Desktop 都能看到增量与终态。关一页、A→B 快切、断线、同库重启均能恢复正确视图。换库丢弃旧游标。用长回复核对界面能跟上，且保留审批与结束状态。 | Desktop 先取消直连，再经等权限的 IPC 取新快照；无法保证范围时停用实时视图。Web 可继续使用仍获授权的列表和文件读取。 |

迁移现有扩展时，用「会话记录」验证摘要浮窗、正文面板各自的授权，复用扩展已有的字段筛选（隐藏记录、工具私有字段和生成图片不进入该视图）。在一个窗口等候工具详情或草稿确认时，分别触发断流、撤权后再授权、切到另一会话，确认旧回包和旧确认均失效，另一窗口的合法绑定仍可用。隐藏页重开时不能显示已撤权的正文。「侧栏工作台」从聊天进入也无会话读权。[字段筛选](../../../apps/desktop/src/main/features/desktop-extensions/session-access.ts) · [会话记录的 Electron 验收](../../../apps/desktop/tests/plugin-apps-electron/session-records-check.ts)

### 阶段 3 · 创建、发送与运行控制

**交付**　普通新建、发送、排队、停止和普通审批走 SDK。新建前保存会话 ID，复用协议已有的 `create({ id, … })`。daemon 按同一 ID 分配目录、创建或接回 worktree，并核对项目和原创建参数。恢复时按原 ID 只读核对记录。现有 `sessions.get(id)` 会预热 Agent，此处应复用 daemon 的只读会话查询。首条消息使用独立输入 ID。持久会话在发送前保存库身份、会话 ID、输入 ID 和原内容，保存失败就停在草稿。Desktop 沿用现有记录，Web 复用草稿编解码，按库和请求分别保存。临时会话沿用原生命周期。[创建协议](../../../packages/protocol/src/session/session-requests.ts) · [现有 GET 路由](../../../packages/server/src/http/routes/session.ts) · [只读会话查询](../../../packages/server/src/application/session/session-query-service.ts) · [草稿读写](../../../apps/desktop/src/renderer/src/stores/desktop-session/composer-recovery.ts)

**验收**　丢弃受理回包，刷新页面或重启 daemon，按原 ID 查原库。已受理就接回输入及其运行。同库确认从未受理才用原 ID、原内容重试。历史编辑可能删除旧输入，单次查无记录、查询失败或换库都应保留“待核对”。让两个窗口并发重试，确认只创建一个会话、一个 worktree，只受理一次输入，同 ID 不同内容返回冲突。另测插入目标运行已变化、审批时撤权、发送与恢复并发。分别核对输入受理、工具动作派发和执行终态。[发送恢复](../../../apps/desktop/src/renderer/src/stores/desktop-session/prompt-submission.ts) · [daemon 去重](../../../packages/server/src/application/session/execution/run-admission-work.ts) · [历史编辑](../../../packages/services/src/conversations/conversation-transactions.ts)

**回退**　Desktop 仅将后续新操作切回旧入口，结果未知的请求继续按原 ID 核对。关闭视图只取消订阅，停止运行须由用户明确指定目标。

从扩展触发“引用到草稿”时，取消应保持原草稿，确认后只追加一次，两种情况的新增发送数都为零。之后用户主动发送仍使用同一个输入 ID 核对机制。

### 阶段 4 · 可选原生能力与旧 IPC 退役

阶段 4A 将窗口绑定和旧投递拆开，4B 将扩展目录、资源和修订迁到普通凭据。4C 用 `bindHostSession` 与 `unbindHostSession` 替代普通会话的打开和关闭 IPC。4D 将剩余普通操作、限权活动摘要和辅助会话接入 SDK，移除旧正文投递、确认和重新同步。Main 独立核实原生窗口状态，插件仅经隔离通道取得已批准字段。[阶段 4D 实施记录](../plans/2026-12-01-desktop-daemon-direct-phase-4d.md)

**交付**　复用 daemon 的浏览器、电脑具名接口与对应宿主实现，把原生操作依赖的窗口会话绑定从聊天转发器中拆出。插件扩展、辅助视图、全局活动和通知均已切换后，才删除普通会话的 preload 方法、IPC 代理、事件投递和 ACK。Desktop 本机选目录、浏览和预览继续支持离线使用。[daemon 浏览器派发](../../../packages/server/src/application/browser-tools/browser-bridge.ts) · [Desktop 窗口与标签复核](../../../apps/desktop/src/main/features/browser/browser-agent-service.ts) · [业务 App 请求与回执](../../../packages/server/src/application/session/plugins/plugin-app-operation-service.ts)

**验收**　Web 先发普通消息。在同一会话中另发一条明确授权使用电脑的输入，确认仅受理一次，普通 Web 凭据不能替宿主批准电脑操作。审批中切换目标或撤权，实际动作不得执行。能确认未获派发许可时记为“未执行”；已可能执行的请求丢失回包时记为“待核对”，禁止自动重放或另派宿主。只接受原连接对应原请求的回包。电脑返回 `sent` 时仅表示输入已送出，需要观察实际效果后才能报告完成。退出 Desktop 后 Web 仍能聊天。[电脑回执与断线](../../../packages/server/src/application/computer-tools/computer-bridge.ts) · [送出后的效果核验](../../../packages/server/src/application/computer-tools/computer-tool.ts)

同一连接暂时读不到目录时，工作台应保留未保存的草稿并暂停宿主调用。连接被替换时，即使仍是同一库，旧工作台也要释放，用户从新目录重新打开。另验升级确认重载、停用或撤回显示权立即释放、维护期间停止新操作。[工作台验收记录](../plans/2026-11-30-desktop-ui-extensions-batch-3.md)

**回退**　按项停用出错的扩展或原生能力，保留普通聊天及原请求记录。传输回退需满足本方案的同权限条件。原生动作始终经过 daemon 核权和派发，没有有效授权就停止该动作。
