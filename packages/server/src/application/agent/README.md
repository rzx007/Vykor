# 活跃 Agent 与事件接入

管理正在使用的 Agent，把执行事件和子 Agent 活动接回持久会话。

## 入口与流程

`AgentPool` 获取和回收实例；事件投影器接收执行事件，将消息、工具和子运行变化写回会话；恢复模块补齐尚未完成的记录写入。


## 状态归属

AgentPool 与子 Agent 目录保存活跃实例；消息、运行和结算进度保存到传入的存储接口。

每个根会话只有一个 Agent。安装提交后，空闲的旧实例在后台准备新能力。有回合正在使用实例时，等回合释放后再加载或公开已准备好的能力。普通回合使用已就绪的能力，刷新失败在下一次回合结束或安装变更时重试。覆盖安装逐个检查已启动的 Agent 是否可以停用目标插件，确认旧后端退出后提交；已有的其他插件和工作流继续使用原实例。

Daemon 为根会话启用 30 分钟空闲回收，每 30 秒检查一次；独立构造的 `AgentPool` 默认不启动定时器，宿主通过 `idleTimeoutMs` 启用，`0` 禁用。空闲从首次确认没有工作时开始计时，重新获取实例会重新计时。检查依据是实际 Agent 状态、框架的 `canSuspend()`（确认没有运行、维护或仍归框架所有的后代）、全部宿主 Jobs 和 Daemon 的运行队列、待审批/提问及后台任务记录，不使用最后一条事件的时间。Jobs 查询失败或缺少框架暂停判据时保留实例。

检查和关闭按实例依次执行，一个慢检查或慢清理会延后其他空闲实例回收。因此空闲期限是回收条件，不是硬实时截止时间；本轮保留顺序处理，避免额外并行清理状态。

回收前检查 Daemon 主人代次并取得会话独占操作权，再核实实例身份、获取次数和当前工作状态，防止新输入、维护或另一个 Daemon 接管期间关闭正在使用的实例。框架自己持有子 Agent；池只关闭自己创建的根实例。回收只关闭内存资源，不删除 Session、消息或结果；下次获取从当前持久记录重建。后台任务和仍保留的子 Agent 可让根实例长期保持热状态。

编辑最后一条消息时，交互服务在替换持久记录前把已有 Agent 的对话历史标记为需要重读。下一次获取该实例时重新加载持久历史，继续使用同一个 Agent 和已就绪的插件。即使取消编辑后排队的回合，之后的普通回合也会读取已经替换的历史。

Agent 已关闭且只剩 Native Tool 或 MCP 后端待确认退出时，`AgentPool` 单独保留这些后端的清理记录。后续回合从持久记录创建新的 Agent。空闲检查会重试清理，显式关闭、插件维护和 Daemon 退出会等待相关后端确认退出。其他空闲关闭失败仍保留隔离条目。定时器在 Daemon 关闭或启动失败时停止。

`DaemonAgentEventProjector` 必须传入 `projectorId`、`rootSessionId` 与完整的结算存储接口。子 Agent 事件写入失败时，先保存待结算记录，再尝试补偿或重写关闭事件；后续事件先处理未完成结算，应用重启时由 `projection-settlement-recovery.ts` 从存储恢复。存储保存结算状态、重试次数和已处理事件依据，投影器保留当前处理序号来过滤重复事件；测试也使用同一路径。

`agent-transcript.ts` 在替换和重建历史时保存可信结果引用：只有带 `toolResultReferenceVersion: 1` 的元数据才会恢复为 `resultRef`，并校验引用形状和工具名。旧版自由工具元数据不能提升为可补读引用，原始结果正文仍由宿主操作记录保管。

正常投影与启动恢复共用终态回执规则。只有 Kernel `run.completed` 事件携带的真实交付回执才能保存到 Run 的 `metadata.delivery`。终态事件缺少回执时，清空原有的同名声明。Goal 结算据此读取可信回执，交付进展与 Run 状态分别保存。

`ToolAppOriginProjector` 从运行时捕获的工具绑定核实应用来源。`McpToolCall` 成功返回经过检查的 MCP 工具结果时，引擎随完成事件提供实际目标名。消息仍保留原调用，应用来源同时保存目标和原调用名，供桌面端打开页面时核对。

## 主要文件

| 文件 | 主要接口或用途 |
| --- | --- |
| [agent-pool.ts](./agent-pool.ts) | `AgentPoolSessionQueries`、`AgentPoolContext`、`AgentPool` |
| [agent-transcript.ts](./agent-transcript.ts) | `AgentTranscriptAttachment`、`AgentTranscript`、`buildAgentTranscript`、`agentMessagesToTranscript`；历史加载时合并附件资源服务重新解析的内容，不直接信任持久化本地路径 |
| [daemon-agent-event-projector.ts](./daemon-agent-event-projector.ts) | `DaemonAgentEventProjectorContext`、`DaemonAgentEventProjector` |
| [index.ts](./index.ts) | 汇总本分类的公开接口 |
| [live-child-agent-directory.ts](./live-child-agent-directory.ts) | `LiveChildAgentDirectory` |
| [projection-settlement-recovery.ts](./projection-settlement-recovery.ts) | `DAEMON_AGENT_PROJECTOR`、`DaemonAgentSettlementPayload`、`projectionSettlementInput`、`decodeDaemonAgentSettlement` 等 |
| [tool-app-origin-projector.ts](./tool-app-origin-projector.ts) | `ToolAppOriginProjector` |

## 测试与维护

实例复用、子 Agent 登记和执行事件转写放在这里；一次运行的业务流程放在 session/execution。

测试放在本分类同层的 `__test__/`；覆盖多个子分类的测试放在共同上层的 `__test__/`。迁移文件时同步导入、公开入口和文档链接。


## 共用执行核心（阶段 A）

DaemonAgentEventProjector 是 child 持久投影的唯一入口；LiveChildAgentDirectory 只保存到真实 handle 的接线，不复制结果与运行状态。

子 Run 绑定时从已核实的父 Run 继承普通会话限制，后续子运行和更深层子运行沿用同一规则。工具派发仍从持久 Run 记录检查能力，不能通过委派获得原生或管理工具权限。

Daemon Jobs 收到子会话 ID 后，先经 `LiveChildAgentDirectory.resolveRootSessionId` 找到根会话池中的宿主，再通过它的 `resolveSessionHost` 读取该子会话已有的实际宿主，并直接使用该宿主的 `jobs`。子会话的子任务范围、工具授权和按轮次发送由原有执行核心处理。暂停或关闭后没有可用实例时继续读取归档，查询本身不恢复实例。

阶段 B 把 run 终态与 child.closed 都交给既有 `retry-terminal-projection` 补保存；启动、输入和工具失败仍传回执行核心。旧终态保存故障不阻塞无关新事件。独立恢复补齐原 run/transcript，仅在 task.runId 匹配时更新摘要；原 delivery error 的保存确认谓词直接读取原 settlement 是否 resolved，让已修复结果可按现有上限淘汰。Shell 的 `process-terminal:<execution.id>` 载荷走同一恢复入口。

子任务终态通过内部 [child-task-result.ts](child-task-result.ts) 分别映射 output、真实 error 与 childFailure。正常保存和恢复重放共用字段规则，不从报告推导错误；恢复比较也检查错误和失败元数据。新 Run 绑定时清除旧 childFailure，旧终态只更新匹配 runId 的 Task。child.closed 携带父运行上下文，恢复时只接纳可核实的子运行报告身份或原有启动记录身份，普通 Run 由其自身终态事件修复。
