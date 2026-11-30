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
| 部分直连 | 已切换功能可绕开 preload 和主进程代理，验收及回退期结束后再删对应代码。 | 页面接手列表、文件读取和订阅，Desktop 过渡期仍可用旧入口。 |
| 普通会话全面直连（目标） | 普通会话代理、逐窗口事件转发和投递 ACK。 | Web 和 Desktop 共用查询、订阅、草稿与恢复逻辑。daemon 承担授权和去重，Main 只承担仍需宿主的职责。 |

## 目标 SDK 与最小用例

用户从侧栏选中 `sessionID`，视图提供可取消的 `signal`，提交回调收到的 `inputID` 已写入草稿。下面是目标 SDK 的写法。构造函数沿用 Vykor 的现有入口，资源名、对象参数和末尾的 HTTP 请求选项采用 OpenCode 风格。[OpenCode 官方 JS client](https://opencode.ai/docs/build/client/) · [Vykor 当前 SDK](../../client-sdk.md)

```ts
import { VykorClient } from "@rzx/client"

const client = new VykorClient({ baseUrl, token })
const sessions = await client.session.list({ limit: 20 }, { signal })
const preview = await client.file.readText({ sessionID, path: "README.md" }, { signal })

composer.onSubmit(({ inputID, text }) => client.session.prompt({ sessionID, inputID, text }))
for await (const view of client.session.subscribe({ sessionID, signal })) {
  renderConversation(view.messages)
}
```

- **发送。** 脚本可只传 `{ sessionID, text }`，SDK 自动生成输入 ID。聊天界面传入草稿里保存的 ID，以便刷新后继续核对。`prompt` 返回受理回执，排队中的输入可能还没有 Run ID。需要最终结果的脚本在拿到 Run ID 后调用已有的 `waitForRun`。[发送与回执](../../../packages/client/src/resources/session/session-resource.ts) · [等待指定运行](../../../packages/client/src/state/wait-for-run.ts)
- **观察。** OpenCode 的 `event.subscribe()` 提供实时事件。Vykor 的目标方法 `session.subscribe()` 把现有 `syncEvents` 的结果整理成可显示的会话视图。SDK 已负责快照、游标（最后已应用的事件位置）和断线恢复。切换会话时用 `AbortSignal` 取消旧视图，已受理的运行继续执行。[OpenCode 事件语义](https://opencode.ai/docs/build/client/#stream-events) · [同步流程](../../../packages/client/src/state/sync.ts) · [现有消息选择函数](../../../packages/client/src/state/selectors.ts)

新签名随使用它的界面逐批增加。列表和搜索转调现有 `sessions`，文件预览转调 `files`，迁到发送时才接入 `sessions.create/admitPrompt`。现有 CLI、TUI 和 SDK 用户继续使用原方法。两套调用写法共用同一套传输、错误类型和去重判定。

## 连接、权限与原生能力

OpenCode 在指定提交中只向页面交付本机后台 URL。Electron 对来自可信顶层页面、发往当前后台精确来源且尚无鉴权头的请求补 Basic 凭据。子页面、没有 frame 的请求及其他端口均不获补头。这能在 Desktop 隐藏凭据；独立 Web 仍需要授权，普通与管理操作也需要后台逐项区分。Vykor 统一由 daemon 签发和核验普通凭据。[OpenCode 端点与凭据](https://github.com/anomalyco/opencode/blob/797fa27bc5227867fc32273fc0547d7d268a3136/packages/desktop/src/main/service/sidecar-credentials.ts#L21-L38) · [主进程请求筛选](https://github.com/anomalyco/opencode/blob/797fa27bc5227867fc32273fc0547d7d268a3136/packages/desktop/src/main/windows/security.ts#L95-L126)

- **今天的边界。** 健康和能力探测可匿名。配置实例 Bearer 令牌后，多种管理接口与会话接口接受同一令牌；未配置令牌时，本机普通 HTTP 鉴权会放行。浏览器跨域访问受 CORS（服务端允许的网页来源）限制，默认列表为空，仅接受明确列出的 HTTP(S) 来源。桌面正式页通过本地文件加载，其 CSP（页面安全策略）默认只允许连接自身。[daemon 鉴权](../../../packages/server/src/http/server.ts) · [来源校验](../../../packages/server/src/http/support.ts) · [页面策略](../../../apps/desktop/src/renderer/index.html)
- **取得普通凭据。** 建议首版由可信 CLI 向 daemon 申领短期凭据，用户在可信 Web 页输入地址和凭据。Desktop 由 Main 向核实过的主窗口顶层文档交付同类凭据。SDK 复用现有 `fetch` 鉴权头发 HTTP 请求和订阅事件。令牌只放内存，过期或刷新后重新授权。一次性配对码可等需要免手工输入时再加。[已有浏览器连接示例](../../../apps/client-docs/examples/browser/connect.ts) · [连接参数约定](../../remote-attach.md)
- **授权范围。** 首批凭据只读获准项目中的会话。daemon 校验操作、会话及所属的文件、图片、附件和事件，到期或撤权就关闭已有流。阶段 3 才开放普通写入和审批，创建或派生会话也须核对工作目录。全局设置、实例凭据、维护和授予新目录留给可信管理入口。Desktop 按实际窗口、顶层文档及来源核验凭据和管理 IPC 的调用者。插件与网页预览沿用隔离来源和沙箱，子页面及宠物窗口无权取得主页面凭据或调用管理接口。[管理包](../../../packages/daemon-admin/README.md) · [preload](../../../apps/desktop/src/preload/index.ts) · [插件文档隔离](../../../apps/desktop/src/main/features/plugin-apps/document-security.ts)
- **重连与切换。** daemon 提供跨重启可核实的会话库身份。复用旧端口或换端口都要重新握手；只有确认同一库，才可接回待核对的输入。每个标签页或窗口独立取消旧视图，并丢弃切换前的迟到响应。Desktop 销毁窗口或导航时撤销文档授权，切会话时撤回相应原生绑定。[现有订阅的取消与代次检查](../../../packages/client/src/state/session-sync-controller.ts)

## 分阶段实施与回退

各批用真实入口验证，可以模拟模型、切断连接或丢弃回包。Desktop 只在旧通道与协议仍兼容且操作已获授权时切回 IPC。权限被拒时直接显示错误。独立 Web 缺少能力时只停用受影响的功能。

### 阶段 1 · 限权连接与会话列表

**交付**　Web 和 Desktop 共用现有侧栏。首屏只查一次列表，局部刷新复用同一方法，搜索走已有搜索接口。拆开 `bootstrap()` 中的会话、项目和本机信息。Web 只读启动跳过桌面草稿恢复，Desktop 保留离线外壳和旧草稿。独立 Web 使用稳定的可信 HTTP(S) 页面地址，可由固定端口的 daemon 同源提供。若连接自动发现的动态端口，草稿继续归属同一网页来源。安装版应给离线外壳一个可精确校验的应用来源，单独允许该来源访问指定 daemon，保留对 `null` 来源的拒绝。切换来源前迁回旧草稿和待核对记录。[首屏入口](../../../apps/desktop/src/renderer/src/stores/desktop-session/bootstrap-actions.ts) · [本机 daemon 启动](../../../apps/cli/src/ensure-daemon.ts)

**验收**　普通浏览器、开发版和安装版 Desktop 均能用限权凭据列会话。保留 400 条上限、内存会话过滤、活动与归档排序、项目隐藏规则。跨域预检允许 SDK 的鉴权头和协议头，正式主页面只连接指定 daemon。匿名或越权读会话、普通凭据调用管理接口、插件或预览领取凭据均被拒。daemon 离线时 Desktop 从冷启动仍能选目录、浏览和预览本机文件。

**回退**　Desktop 恢复旧的列表、搜索和启动聚合。Web 在缺少限权能力时提示所需版本。实例令牌留在受信进程内。

### 阶段 2 · 先迁会话文件，再迁实时订阅

| 可独立交付 | 通过条件 | 回退 |
| --- | --- | --- |
| **文件树和文本预览**接已有文件 API，传会话 ID 和相对路径。[文件路由](../../../packages/server/src/http/routes/session-files.ts) | 项目根与 worktree 各放一份同名文件，预览显示 Agent 使用的那份。覆盖 WSL、越界链接、拒读、截断、切会话时迟到的响应。 | 停用会话预览并显示原因，用户仍可显式打开本机浏览。 |
| **实时订阅**由 SDK 取快照、接事件和恢复，页面可合并连续文本刷新。[现有同步流程](../../client-sync-flow.md) | CLI 在该会话发消息，两个网页标签和 Desktop 都能看到增量与终态。关一页、A→B 快切、断线、同库重启均能恢复正确视图。换库丢弃旧游标。用长回复核对界面能跟上，且保留审批与结束状态。 | Desktop 先取消直连，再从原 IPC 取新快照。Web 保留已授权的文件与列表读取，提示实时视图已离线。 |

### 阶段 3 · 创建、发送与运行控制

**交付**　普通新建、发送、排队、停止和审批走 SDK。新建前保存会话 ID，复用协议已有的 `create({ id, … })` 和 `sessions.get(id)`。daemon 按同一 ID 分配目录、创建或接回 worktree，并核对项目和原创建参数。首条消息使用独立输入 ID。持久会话在发送前保存库身份、会话 ID、输入 ID 和原内容，保存失败就停在草稿。Desktop 沿用现有记录，Web 复用草稿编解码，按库和请求分别保存。临时会话沿用原生命周期。[创建协议](../../../packages/protocol/src/session/session-requests.ts) · [现有目录分配](../../../apps/desktop/src/main/features/session/session-operations.ts) · [草稿读写](../../../apps/desktop/src/renderer/src/stores/desktop-session/composer-recovery.ts)

**验收**　丢弃受理回包，刷新页面或重启 daemon，按原 ID 查原库。已受理就接回输入及其运行。同库确认从未受理才用原 ID、原内容重试。历史编辑可能删除旧输入，单次查无记录、查询失败或换库都应保留“待核对”。让两个窗口并发重试，确认只创建一个会话、一个 worktree，只受理一次输入，同 ID 不同内容返回冲突。另测插入目标运行已变化、审批时撤权、发送与恢复并发。分别核对输入受理、工具动作派发和执行终态。[发送恢复](../../../apps/desktop/src/renderer/src/stores/desktop-session/prompt-submission.ts) · [daemon 去重](../../../packages/server/src/application/session/execution/run-admission-work.ts) · [历史编辑](../../../packages/services/src/conversations/conversation-transactions.ts)

**回退**　Desktop 仅将后续新操作切回旧入口，结果未知的请求继续按原 ID 核对。关闭视图只取消订阅，停止运行须由用户明确指定目标。

### 阶段 4 · 可选原生能力与旧 IPC 退役

**交付**　复用浏览器、电脑和插件各自的桥接与授权，把它们需要的窗口会话绑定从聊天转发器中拆出。核对辅助视图、全局活动和通知的消费者后，删除普通会话的 preload 方法、IPC 代理、事件投递和 ACK。BobanNomi 可供参考的是按需启用宿主能力，普通聊天继续走同一套公开 SDK。[浏览器桥](../../../apps/desktop/src/main/features/browser/browser-bridge.ts) · [窗口与会话复核](../../../apps/desktop/src/main/features/browser/browser-agent-service.ts) · [原订阅服务](../../../apps/desktop/src/main/features/session/session-subscription-service.ts)

**验收**　Web 发起会话，Desktop 为该会话授权浏览器能力，退出 Desktop 后网页仍能聊天。审批后切换窗口、会话、标签页或断开宿主，Main 在实际派发前复核目标；已派发而结果不明的操作先核对。辅助与全局事件各守授权范围，维护模式阻止新操作。

**回退**　按项停用原生能力。普通 IPC 删除前可切回已有实现，删除后使用已验证的兼容版本，保留原请求记录。
