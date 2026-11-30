# Vykor 普通会话直连 daemon 的迁移方案

> 状态：提案。普通会话全面直连、支持独立 Web、SDK 采用 OpenCode API 风格的方向已确认。以下四个阶段均待实施验收。

最终交付是同一套聊天界面在普通浏览器和 Desktop 中运行。只启动 daemon（运行 Agent 并保存会话的后台进程），用户就能新建或继续会话、发送消息、看流式回复、处理普通审批、停止运行并查看会话文件。打开 Electron 后，同一会话可以使用用户授权的嵌入浏览器、电脑控制和本机文件操作。

**首个里程碑覆盖阶段 1 和 2。** 不启动 Electron，在浏览器打开现有侧栏，选择一个真实会话，预览该会话工作区的文件，并实时看到 CLI 在该会话发消息产生的回复。用这个场景先验证会话身份、读权限和断线恢复，再迁移有副作用的写入。

## 现有入口与目标分工

今天 Desktop 的聊天请求从渲染页面经 preload（向页面提供桌面方法的预加载脚本）和 IPC（进程间通信）进入 Electron Main。Main 发现或启动 daemon，核对协议和数据目录，持有实例凭据，使用公开 SDK 请求 daemon。CLI 和 TUI 已直接使用这套 SDK。[Desktop 连接服务](../../../apps/desktop/src/main/features/session/daemon-connection-service.ts) · [CLI 入口](../../../apps/cli/src/print-session.ts) · [TUI 入口](../../../apps/frontend/src/hooks/useServerSync.ts)

| 能力 | 今天的关键工作 | 目标调用链与状态归属 |
| --- | --- | --- |
| 会话列表、搜索、首屏 | 列表 IPC 将结果分为活动与归档，补桌面分类。首屏另从 `bootstrap()` 聚合会话、项目、模型及本机目录信息。 | 页面 → SDK → daemon。daemon 给出可核实的会话及工作区事实，界面排序、分组。宿主单独提供本机信息。[当前首屏](../../../apps/desktop/src/renderer/src/stores/desktop-session/bootstrap-actions.ts) · [列表与聚合](../../../apps/desktop/src/main/features/session/session-service.ts) |
| 会话文件 | 文件面板传本机根路径给 Main。daemon 已有按会话列目录、查询文件信息和读取文本的 API。 | 页面 → SDK → daemon → Agent 的实际执行环境。请求只带会话 ID 和相对路径。daemon 根据会话选择工作目录或 Git worktree（独立工作目录），处理 WSL 路径、读取策略和链接边界。[文件面板](../../../apps/desktop/src/renderer/src/components/desktop/tools/files/files-tool.tsx) · [文件 SDK](../../../packages/client/src/resources/files/files-resource.ts) · [执行根解析](../../../packages/server/src/runtime/session-execution-environment.ts) |
| 普通消息与运行控制 | 页面保存待发送记录。Main 分派普通发送、电脑操作或插件上下文，daemon 保存输入和 Run（一次执行）。新建会话还可能由 Main 分配目录或创建 worktree。 | 页面 → SDK → daemon。daemon 负责创建、受理、排队、审批与运行结果。页面保存草稿、原请求 ID 和待核对状态。需要原生能力时，宿主为该输入单独授权。[发送入口](../../../apps/desktop/src/main/features/session/ipc.ts) · [创建与目录分配](../../../apps/desktop/src/main/features/session/session-operations.ts) |
| 会话事件 | Main 按窗口绑定主会话和辅助视图，消费 SDK 事件、合并增量，每个订阅一次投递一批。页面回 ACK，表示该批更新的处理结果。 | 页面直接取快照并接 SSE（持续接收后台事件的 HTTP 连接）。daemon 保存权威状态，SDK 合并变化，界面控制刷新频率。删除事件转发前，须拆出插件、浏览器和电脑仍依赖的窗口绑定。[订阅与 ACK](../../../apps/desktop/src/main/features/session/session-subscription-service.ts) · [SDK 恢复流程](../../../packages/client/src/state/sync.ts) |
| 管理与本机操作 | 设置、凭据和维护由 Main 通过内部资源访问。本机选目录、浏览、文档预览、保存及系统打开由 Main 核实路径。 | 可信管理入口 → Main 或 CLI → 管理接口。Desktop 本机文件入口 → 具名 IPC → Main，即使 daemon 离线仍可使用。独立 Web 的会话文件始终从 daemon 读取。[管理包](../../../packages/daemon-admin/README.md) · [本机工作区服务](../../../apps/desktop/src/main/features/workspace/README.md) |

两个相似的 IPC 展示了迁移边界。会话改名只校验 ID 和标题，调用 `client.sessions.update` 并转换返回值，可以删除这层转发。读取消息片段还会在读取生成图片前后检查窗口的会话绑定。迁移这个接口时，daemon 要先核实图片属于该会话，页面切换后也要丢弃旧结果。[会话改名](../../../apps/desktop/src/main/features/session/session-operations.ts) · [消息片段与图片绑定](../../../apps/desktop/src/main/features/session/session-service.ts)

| 选择 | 能删掉的代码 | 页面接手的工作与取舍 |
| --- | --- | --- |
| 维持 Main 代理 | 无。可以单独修正会话文件的读取来源。 | 页面继续消费桌面类型和事件，依赖 Electron 才能聊天。 |
| 部分直连 | 已迁查询的 preload 方法、IPC handler 和结果转换。 | 页面用 SDK 读取数据，过渡期同时维护直连和 IPC。按功能设开关，适合阶段 1 和 2。 |
| 普通会话全面直连（目标） | 普通会话代理、逐窗口事件转发和投递 ACK。 | Web 和 Desktop 共用查询、订阅、草稿与恢复逻辑。daemon 承担授权和去重，Main 只承担仍需宿主的职责。 |

## 目标 SDK 与最小用例

公开入口采用 OpenCode 的资源分组和方法命名。会话操作放在 `client.session`，通过一个对象传入业务参数，例如 `client.session.prompt({ sessionID, text })`。普通 HTTP 方法的取消信号等请求选项放在最后一个参数。订阅使用 TypeScript 原生的异步迭代，调用方可用 `AbortSignal` 结束观察。构造客户端沿用 Vykor 的 `new VykorClient({ baseUrl, token })`。[OpenCode 官方 JS client](https://opencode.ai/docs/build/client/)

下面是**迁移后的调用示例**。用户已从侧栏选中会话。连接入口提供短期限权凭据，聊天组件提供提交回调和渲染函数。`session.subscribe` 是 Vykor 建议的会话视图接口，首次给出快照，随后提供合并后的视图。OpenCode 的 `client.event.subscribe()` 只推送实时事件。Vykor 继续复用自己的快照、游标（最后已应用的事件位置）和重连逻辑。[当前 SDK 手册](../../client-sdk.md) · [OpenCode 事件语义](https://opencode.ai/docs/build/client/#stream-events)

```ts
import { VykorClient } from "@rzx/client"

const client = new VykorClient({ baseUrl, token })

// 草稿在首次提交前保存 inputID。恢复页面时能据此查回原输入。
composer.onSubmit(({ inputID, text }) =>
  client.session.prompt({ sessionID, inputID, text })
)

// 页面切走时取消 signal。已受理的普通运行继续由 daemon 执行。
for await (const view of client.session.subscribe({ sessionID, signal })) {
  renderConversation(view.messages)
}
```

这个例子里，用户在网页输入“概括 README”，刷新后仍可接回原会话。侧栏和文件面板的目标写法同样只需要连接和业务参数：

```ts
const sessions = await client.session.list({ limit: 20 }, { signal })
const preview = await client.file.readText({ sessionID, path: "README.md" }, { signal })
```

普通脚本可以只传 `{ sessionID, text }`，由 SDK 生成本次输入 ID。`prompt` 返回 daemon 的受理回执。若回执已有 Run ID，CLI 可调用现有的 `waitForRun` 等待最终状态和消息。若输入仍在排队，先按输入 ID 跟踪，等 daemon 分配运行后再等待。界面直接消费会话视图。普通 HTTP 方法返回有类型的业务结果，遇到 HTTP 错误沿用 SDK 的 `VykorApiError`，无需调用者解析原始响应。[现有回执类型](../../../packages/client/src/types/index.ts) · [等待指定运行](../../../packages/client/src/state/wait-for-run.ts) · [HTTP 传输与错误](../../../packages/client/src/transport/http-transport.ts)

第一批实施时为 `session.list/create/prompt` 等新入口核定类型和示例。现有调用方使用的 `sessions.list/create/admitPrompt`、`files.readText` 和 `syncEvents` 保持兼容。新旧入口共用 HTTP 传输、权限、请求 ID 和状态合并实现。每批从网页和 CLI 的真实调用点验证易用性，再更新公开 SDK 文档与示例。

## 连接、权限与原生能力

OpenCode 在指定提交中只把后台 URL 交给页面。首次连接和重连都会更新 Main 保存的端点。Electron 检查请求来自应用自己的顶层 frame、目标与当前本机后台同源（协议、主机、端口都相同），且没有已有的鉴权头，才补上 Basic 凭据。子页面、没有 frame 的请求以及其他端口都不获得这个凭据。这个钩子限于 Electron 的本机连接，没有为普通网页签发限权身份。[OpenCode 端点与凭据](https://github.com/anomalyco/opencode/blob/797fa27bc5227867fc32273fc0547d7d268a3136/packages/desktop/src/main/service/sidecar-credentials.ts#L21-L38) · [OpenCode 请求筛选](https://github.com/anomalyco/opencode/blob/797fa27bc5227867fc32273fc0547d7d268a3136/packages/desktop/src/main/windows/security.ts#L95-L126)

- **取得连接。** Desktop 的 Main 继续发现或启动本机 daemon，向核实过的主窗口顶层文档交付地址和普通凭据。独立 Web 首版建议由本机 CLI 提供一次性配对码，页面向 daemon 换取同类凭据。两端之后都用标准 `fetch` 发请求。配对和限权属于待实现能力。现有浏览器示例已能用显式地址和令牌握手、列会话。[现有浏览器示例](../../../apps/client-docs/examples/browser/connect.ts) · [本机与远程连接](../../remote-attach.md)
- **凭据分权。** 当前健康和能力探测可免鉴权，普通会话及多种管理路由共用实例 Bearer（持有该令牌即可使用相应身份）。仅由 Main 给页面请求补头可以隐藏令牌，但要隔离管理权限，还得在 Main 按方法、路由和对象重复判定，普通浏览器也需要独立授权入口。目标由 daemon 签发可撤销、限时的普通凭据，对每次操作、会话及关联对象核对权限。列表允许看到的范围单独定义，附件、审批和事件流继承所属对象的范围。实例凭据保留在受信进程中。普通凭据由页面保存在内存中，通过鉴权头用于 HTTP 和 SSE；配对码一次兑换后失效。[Vykor HTTP 鉴权](../../../packages/server/src/http/server.ts) · [HTTP 与 SSE 传输](../../remote-attach.md)
- **页面隔离。** 当前正式页用本地文件加载，CSP（页面允许连接哪些地址）默认只允许自身；daemon 的 CORS（允许哪些网页来源跨域访问）默认空，仅接受列出的 HTTP(S) 来源。实施时为正式主页面确定可精确识别的来源，开发版单独配置，限制实际连接目标并验证带协议版本头的浏览器预检。更换页面来源要恢复旧草稿和发送记录。普通页面只获得聊天权限；管理 IPC 收窄到经 Main 核实的管理入口。发放凭据时核实窗口、实际顶层文档及来源，插件、网页预览、子 frame 和宠物窗口均不获发。保留既有沙箱及预览网络限制。[页面策略](../../../apps/desktop/src/renderer/index.html) · [来源校验](../../../packages/server/src/http/support.ts) · [preload 暴露面](../../../apps/desktop/src/preload/index.ts) · [插件文档隔离](../../../apps/desktop/src/main/features/plugin-apps/document-security.ts)
- **身份与失效。** daemon 给出可核实的会话库身份，用来判断重连后能否核对原请求。页面另用连接代次和视图代次识别迟到响应。重启换端口或复用原端口均重新握手；切库、撤权和维护期间终止相应请求与已打开的流。窗口销毁或导航时撤销其文档授权，切会话时释放旧视图和绑定到它的原生权限。其他有权观察同一会话的窗口独立工作。
- **工作区授权。** 创建、恢复和派生会话时，daemon 核对获准的项目和执行目录。页面能选择已授权项目；新增本机根目录需通过可信入口授权。文件 API 再按该会话实际使用的根目录检查相对路径。这样即使普通页面能够创建会话，也不能自行扩大可读目录。
- **原生扩展。** Electron 向 daemon 登记实际可提供的能力，按用户授权把窗口、会话和目标标签页或设备绑定到本次操作。daemon 核实本轮资格，Main 在审批返回和实际派发前复核目标。宿主断开时收回绑定，界面报告该项操作不可用，已受理的普通聊天仍能在 Web 继续。BobanNomi 的会话库识别、输入核对和按需准备电脑能力可作参考；其完整工作台经宿主消息通道转发请求，Vykor 的普通会话使用页面直连。[现有浏览器桥](../../../apps/desktop/src/main/features/browser/browser-bridge.ts) · [窗口与会话复核](../../../apps/desktop/src/main/features/browser/browser-agent-service.ts)

## 分阶段实施与回退

各阶段从用户真实入口验收。测试可准备工作区、模拟模型、切断连接或丢弃响应；握手、授权、提交和结果核对均走生产代码。每阶段记录覆盖的客户端、daemon 版本及实际验证结果后，再删除对应旧入口。

### 阶段 1 · 独立 Web 入口、限权连接与会话列表

- **交付**：提供可由普通浏览器打开的主页面，首选由本机 daemon 同源提供构建产物。开发服务或单独部署的 Web 使用明确列出的来源。解除页面启动和草稿恢复对 `window.desktop` 的强制依赖。拆分 `bootstrap()`，让首屏和局部刷新复用列表查询，让搜索走对应的 SDK 方法。本机目录及旧受管路径分类由能核实它的一端提供。连接阶段区分 daemon 离线、权限不足和协议不兼容。[页面启动](../../../apps/desktop/src/renderer/src/main.tsx) · [草稿恢复](../../../apps/desktop/src/renderer/src/stores/desktop-session/composer-recovery.ts)
- **通过条件**：普通浏览器、开发版和安装版 Desktop 能连到同一 daemon。侧栏首次加载只取一次列表，保持现有 400 条上限、内存会话过滤、归档、排序和项目隐藏规则。普通凭据请求管理操作被拒，插件和预览无法取得主页面权限。Desktop 在 daemon 离线时仍可从冷启动选择、浏览、预览本机目录。
- **回退**：按功能关闭 Desktop 直连，恢复原列表、搜索和启动聚合。旧 daemon 缺少限权能力时使用兼容的具名 IPC；独立 Web 显示所需能力和版本，不领取实例凭据。

### 阶段 2 · 会话文件与实时读取

- **交付**：先接会话文件树和只读文本预览，再接历史快照与单会话 SSE，两者可独立启用。文件标签按来源、会话和相对路径区分。目录按需展开，显示截断和不支持的类型；本机文件保存、图片及文档预览保留各自入口。每个会话视图独立取消观察，SDK 逐条应用事件，界面可合并高频文本刷新。受理、审批和结束状态及时可见。[会话文件路由](../../../packages/server/src/http/routes/session-files.ts) · [同步流程](../../client-sync-flow.md)
- **通过条件**：项目根与 worktree 同名文件返回 Agent 看到的内容，覆盖 WSL、拒读、越界链接、超限和切换时迟到的结果。CLI 在原会话发消息，两个网页标签和 Desktop 均能看到；关闭一页、快速切换 A→B、流中断、同库重启后均能取得正确快照。换库时旧游标失效。记录大对话首屏和连续输出时的刷新开销。[真实文件测试](../../../tests/server-client/session-files.test.ts) · [Desktop 原有投递与积压用例](../../../apps/desktop/src/main/features/session/session-subscription-service.coalescing.test.ts)
- **回退**：先停该视图的直连流，再用原 IPC 重新取快照，避免双重投递。文件读取可经具名 IPC 调用同一 daemon 文件服务，并维持相同授权。离线或缺少文件能力时提示会话文件不可用；拒读时保留原错误。本机浏览由用户显式打开。

### 阶段 3 · 会话创建、消息与运行控制

- **交付**：普通新建、发送、队列、停止和普通审批走 SDK。项目外目录分配、worktree 创建与绑定交给 daemon，页面提交用户的位置选择。创建会话和首条消息分别有可核对的身份及结果。普通持久会话在派发前保存会话库、会话 ID、输入 ID 和原内容。网页可用 IndexedDB（浏览器本地数据库）保存草稿与待核对记录，临时会话沿用其生命周期。daemon 提供按原 ID 核对持久记录的途径。未出现在界面、有限历史或当前快照里的输入仍可能已受理。相同 ID 携带不同内容时返回冲突。
- **通过条件**：真实创建或发送成功后丢弃 HTTP 回包，刷新页面或重启 daemon。恢复时先在原库查原创建请求或原输入。已受理就接回原运行；只有同一数据源确认未受理才可用原 ID 和原内容重试。查询失败或已换库则保留“待核对”。创建成功只生成一个会话，两窗口重试同一输入只生成一次运行。HTTP 受理、工具动作派发和 Run 最终状态分别展示。另测插入当前运行时目标已变化、待审批时撤权、发送与目标恢复并发。[当前消息恢复](../../../apps/desktop/src/renderer/src/stores/desktop-session/prompt-submission.ts) · [当前新建与首发](../../../apps/desktop/src/renderer/src/stores/desktop-session/start-session-action.ts) · [daemon 去重判定](../../../packages/server/src/application/session/execution/run-admission-work.ts)
- **回退**：后续新操作可切回旧发送入口。已经派发或受理结果未知的操作继续按原 ID 核对，禁止在切换传输时自动再发。一个视图关闭只取消它的观察，停止运行须显式指定原会话和目标运行。

### 阶段 4 · 可选原生宿主与旧通道退役

- **交付**：将权限所依赖的窗口会话绑定从聊天事件转发器拆出。宿主浏览器、电脑、插件上下文各自核对授权，同一输入只通过普通 SDK 提交一次。单独核对辅助会话、全局活动和通知的消费者，再删除已迁普通入口的 preload 方法、IPC handler、主进程转发和视图 ACK。
- **通过条件**：Web 开始聊天，Desktop 打开同一会话并授予浏览器能力，退出 Desktop 后 Web 继续聊天。切换会话、标签、窗口、导航或断开宿主后，旧引用及待审批操作均不能再派发。已派发但执行结果未知的动作先核对结果。全局活动和辅助视图只收到各自授权范围内的事件，后台维护仍能停止接收新操作。
- **回退**：原生能力可按项停用。旧通道退役前按视图撤回切换；退役后如需恢复旧客户端，沿用已验证的兼容版本及原请求记录。普通直连会话独立于宿主存续。
