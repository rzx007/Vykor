# Product Surface Integration

> 状态：CLI、TUI、Web、Desktop、IDE、Bot 和 Workflow 接入 Durable Application 的权威边界。最后核对：2026-11-19。

## 共同原则

一个产品入口可以有自己的交互方式，但不能有自己的业务真相。Session、Input、Run、消息、权限、Job 和 Workflow 都来自同一个 Durable Application。

```text
产品自己的状态：窗口、路由、选择、输入草稿、通知
共享业务状态：Session、Run、消息、Tool、Permission、Job、Workflow
```

## 接入方式

| 产品 | 推荐入口 | 自己负责 | 不能自己再做一套 |
|---|---|---|---|
| CLI 单次执行 | `@rzx/client`，本机后台管理使用 `@rzx/client/service` | 参数、终端输出、退出码 | 临时 JSON Session、独立 Run 状态机 |
| TUI | `@rzx/client` 会话与同步，斜杠管理命令使用内部资源 | 键盘、布局、选择、权限与提问弹框 | 后台 Task/Workflow 真相、第二个 Agent |
| Web | 浏览器安全的生命周期 SDK + HTTP/SSE | Web 路由、渲染、断线提示 | Node polyfill、直接访问文件和数据库 |
| Desktop | 普通会话和获准的后台平台操作由可信主窗口通过 `@rzx/client` 直连 daemon。具名 IPC 提供连接授权和原生能力 | 窗口、系统集成、离线桌面产品操作 | renderer 直连 SQLite、第二份 Run 状态 |
| IDE | 生命周期 SDK + IDE 宿主桥接 | 编辑器选择、diff、workspace 体验 | 绕过 Permission 直接写文件 |
| Bot | Channel adapter + DurableChannelBridge | 平台鉴权、message ID、ACL、发送 | 独立 Agent history、失败后重跑 Agent |
| Workflow | Application 提供 repository 和 child host | DAG 计划、task snapshot、重试策略 | 第二套 Session/Job/child 所有权 |
| 程序内嵌入 | `createAgentKernel()` 或 `createDefaultNodeAgent()` | 自己持有 live Agent 和关闭资源 | 假装获得 daemon 的跨进程恢复能力 |

## 共享 client 的标准流程

CLI、TUI、Desktop、Web 和 IDE 的普通 Agent 会话直接使用 `@rzx/client`。可信桌面主窗口沿用同一个会话连接，请求定时任务、项目、设置及扩展等获准的 daemon 平台操作。主进程领取和撤销窗口凭据，并处理需要系统或本机状态的操作。 [SDK 资源](../packages/client/src/resources/README.md) · [迁移验收](./superpowers/plans/2026-12-02-daemon-platform-client-unification.md)

1. 调 `/capabilities`，协议版本必须完全匹配。
2. 获取 Session snapshot。
3. 用 snapshot cursor 连接 SSE。
4. 所有事件交给共享 reducer。
5. 断线后从最后 cursor 重连。
6. 写操作只调用资源 API，不直接修改本地 reducer 伪造成功。

脚本等待单个 Run 可调用 `waitForRun(client, { sessionId, runId, signal })`，从相同的快照和实时流取得 `{ run, messages }`。失败与中断也返回真实终态；取消 signal 只结束等待。权限请求必须由审批界面或并行的 `syncEvents` 观察处理。

界面可以先显示“正在提交”，但服务端返回 Input/Run 后必须用服务端 ID 和状态替换临时 UI 状态。

## 把当前任务交给新会话

在 Desktop 项目会话中，对助手说「把这件事开个新会话继续做」。助手会把任务和必要背景作为新会话的首条输入。默认使用项目当前检出目录，明确要求隔离时新建工作副本。

原会话的卡片在目标首轮排队时显示「已排队」，开始执行后显示「处理中」。若卡片提示等待批准，打开目标会话查看并答复。提交失败或结果待核对时，使用原卡片的「核对并重试」。

## 在当前对话观察另一条会话

在 Desktop 当前会话的输入框按 `@` 或「+」，切到「观察进度」，按标题选择目标。输入框会填好指令首行。写下要做的事后排队发送。直接点选会话的默认用法仍是引用历史消息。

也可以在目标会话的「更多 → 复制」菜单使用「复制观察指令」。TUI、CLI 和 HTTP Client SDK（`@rzx/client`）可提交同样的文本。

```text
observe-session <目标会话 ID>
等这轮测试结束，再检查当前项目的调用。
```

后台服务在接纳消息时固定目标当时的一轮运行。当前 Agent 可立即查看状态，或短时等待其结束、请求审批或提出问题。等待超时会返回当时的状态。目标若需要处理，请回到目标会话操作。观察工具仍受当前会话的工具权限限制。

这项授权只属于当前消息创建的运行，适用于同一后台服务上的两个独立持久会话。子会话、分叉、临时会话与渠道会话由各自入口管理。

也可以直接问「桌面打包那边结束了吗」。`SessionLookup` 可按已保存的标题搜索同一工作目录内的会话，结果包含标题、运行状态和更新时间，并遵循当前工具审批设置。有多个候选时，用名称和时间确认要查哪条。需要短时等待或查看当前待办时，先明确选定要观察的会话。[跨会话观察设计](./superpowers/specs/2026-11-06-session-observation-design.md) · [点选与按需查询计划](./superpowers/plans/2026-11-20-session-observation-entry-and-discovery.md)

## CLI

CLI 的 headless prompt 和 TUI 都走 daemon。CLI 可以负责启动本机 daemon、选择输出格式和把最终结果映射为退出码，但不再读取旧项目 Session snapshot 来恢复对话。

需要完全不使用 daemon 的程序应明确选择 SDK 入口；这是另一种部署形态，不是 CLI 的备用持久化路径。

## Desktop 与 IDE

Desktop renderer 和 IDE WebView 都是不可信展示层：

- 不拿 provider secret；
- 不直接访问 SQLite；
- 不自己执行 Tool；
- 通过受控 IPC 或 HTTP 调 main/daemon；
- 文件修改仍经过统一 Permission 和 Sandbox 规则。

PTY、窗口、系统通知等本机能力由 Desktop main 或 IDE extension host 提供，再通过窄接口交给 Runtime。

## Bot

Bot 是“在聊天平台里使用 Vykor 的产品入口”。它不是另一种 Agent。

平台的一条消息先经过 ACL，再用稳定 message ID 进入 daemon。daemon 保存 Chat 到 Session 的映射、Input、Run 和待发送回复。Agent 已完成与平台已收到回复是两个状态；发送失败只重发保存好的回复。

这保证 Bot 对话能在 TUI/Desktop 中看到并继续，也避免平台重试导致 Agent 重复写文件。

详细流程见 [Channels Flow](./channels-flow.md)。

## Workflow

Workflow 负责“任务怎样拆、依赖怎样排、失败怎样重试”，Application 负责“记录放在哪里、谁可以执行、重启怎样收束”。

- Workflow Run snapshot 写入 daemon SQLite。
- 每次 Task retry 新建 Task Attempt。
- child Agent 由 Runtime 创建并受全树预算限制。
- Job API 提供统一 read/wait/send/cancel。
- Workflow 不能保存 live Handle，也不能绕过 Application owner。

## 新产品接入检查表

- 是否先检查 protocol 版本和所需 feature？
- 是否使用共享 client 和 reducer？
- 是否把 prompt 先交给 durable admission？
- 是否使用服务端返回的 Session/Input/Run ID？
- 是否把权限请求交给共用 Permission API？
- 是否从 Job/Workflow API读取长期工作，而非建立本地状态机？
- 是否正确处理断线、重试、409 幂等冲突和 terminal 状态？
- 是否在退出时断开 observer，但不擅自删除 durable 记录？
- 是否没有把 secret、SQLite 或 live Handle 放进 UI 层？

## 相关文档

- 系统全景：[Architecture Overview](./architecture-overview.md)
- 多端同步：[Client Sync Flow](./client-sync-flow.md)
- 协议：[Protocol Contract](./protocol-contract.md)
- Runtime 嵌入：[Vykor Agent SDK](./agent-sdk.md)
- 状态所有权：[Agent Framework Capability Boundary](./agent-framework-capability-boundary.md)

## Desktop 聊天发送时机

主聊天和侧聊在任务运行期间自动决定新消息的发送方式。完全访问时，普通文本补充到当前任务；询问审批与自动审查时，新消息排队。必须单独运行的消息一律排队，旧只读会话沿用当前权限规则。停止按钮独立显示，停止期间暂停同一会话的新提交。侧聊队列随侧聊的会话订阅更新。
