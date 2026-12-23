# 会话应用服务

提供会话命令、查询、输入操作与运行服务的共同入口。

## 入口与流程

命令服务创建或修改会话，查询服务读取快照；`SessionOperationRunner` 按会话串行执行变更，并协调就绪检查、操作许可和事件发布；各子目录完成具体职责。

桌面项目会话的普通排队消息可以触发 `SessionHandoff`。模型根据用户指定的项目，从当前桌面授权范围选择 `projectId`，省略时沿用当前项目。首条指令可以附上已有研究、约束和待办，不复制整段历史。后台按普通新建会话流程准备目录，用同一个事务保存目标、首条输入、首轮运行和来源工具回执，再交给普通执行队列。重试会重新核对项目权限和原编号。

交接提交后，后台订阅目标会话事件。每次按回执中的会话、输入和运行编号核实进展，仅取公开回复、工具名、子代理统计和待处理状态。原工具片段的 `sessionHandoffProgress` 供桌面卡片和下一轮模型请求读取。结束时，后台在同一事务写入卡片终态和独立的助手消息，再通知原会话下次加载最新历史。这个过程不发起新的模型请求。后台启动时先恢复运行状态，再检查尚未回传的回执。中断的运行按中断处理，不重复执行。

`archiveSessionTree` 和删除入口先保留会话的关闭位置，核验授权及实际后代后发布 closing，再中断运行、等待已有读取或初始化释放占用，最后复核关系并完成归档或删除。显式临时删除与客户端到期清理共用这条释放链。已有排他维护冲突仍返回 409，尚未开始关闭时不改变状态；已经受理的关闭若删除失败则保留 closing，供原请求核对和重试，不把已停止的运行伪装成仍可继续。

仅切换 `approvalMode` 时允许活动会话保存，保留 `runtimeRevision`，使当前 Run 和待批准请求继续有效；Node 在后续工具调用开始时读取新方式。首次从默认方式切到显式方式，默认工作模式按 `execute` 比较。修改工作模式、agent 或工具范围仍受原有空闲屏障保护；混合修改其他运行配置时继续增加运行版本。


## 状态归属

会话、输入、消息和运行记录通过 services 保存，串行等待队列保存在操作运行器中；执行实例由 AgentPool 与 runtime 管理。

## 主要文件

| 文件 | 主要接口或用途 |
| --- | --- |
| [index.ts](./index.ts) | 汇总本分类的公开接口 |
| [inputs.ts](./inputs.ts) | `CreateSessionInput`、`ForkSessionInput`、`UpdateSessionInput`、`ClearSessionWorktreeBindingInput` 等 |
| [query-models.ts](./query-models.ts) | `SessionStateSnapshot` |
| [session-application-error.ts](./session-application-error.ts) | `SessionApplicationError` |
| [session-command-service.ts](./session-command-service.ts) | `CreateSessionCommand`、`ForkSessionCommand`、`UpdateSessionCommand`、`SessionCommandStoreOperations` 等 |
| [session-handoff.ts](./session-handoff.ts) | 交接工具、创建与首发事务，以及原交接重试 |
| [session-handoff-tracker.ts](./session-handoff-tracker.ts) | 订阅交接首轮事件、更新进展、回传结论和重启核对 |
| [session-operation-runner.ts](./session-operation-runner.ts) | `SessionOperationRunnerContext`、`SessionOperationRunner` |
| [session-query-service.ts](./session-query-service.ts) | `ListSessionsQuery`、`ListMessagesQuery`、`ListMessagePartsQuery`、`SessionQueryStore` 等 |

## 子目录

| 目录 | 用途 |
| --- | --- |
| [configuration/](./configuration/README.md) | 组合会话运行配置，并发现当前目录可用的技能、插件和模型限制。 |
| [execution/](./execution/README.md) | 负责输入准入、排队控制、运行组装与执行，以及工作目录变化和后台 Shell。 |
| [goals/](./goals/README.md) | 协调会话目标的启动、暂停、续跑和外部等待。 |
| [interactions/](./interactions/README.md) | 处理用户输入的解析、编辑、队列操作和权限回复。 |
| [maintenance/](./maintenance/README.md) | 处理单会话导出、回退、压缩、运行后记忆维护以及工作流恢复。 |
| [plugins/](./plugins/README.md) | 管理会话插件选择、能力授权、插件应用调用、通知与历史展示记录读取。 |
| [transcript/](./transcript/README.md) | 把执行变化转换为持久消息和可订阅事件，并整理会话引用的文本。 |

## 测试与维护

跨分类协调、公共命令类型与查询模型留在本层，具体执行、插件和记录处理放入下方分类。

测试放在本分类同层的 `__test__/`；覆盖多个子分类的测试放在共同上层的 `__test__/`。迁移文件时同步导入、公开入口和文档链接。

普通会话读取把已验证的项目筛选条件交给 `SessionQueryService`。仓库先筛选再排序和截取，正文搜索也从筛选后的记录开始。老的内部查询签名继续可用。
