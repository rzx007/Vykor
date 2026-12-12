# 会话输入与消息记录

管理输入、消息、消息部件、增量输出以及会话树操作。

## 入口与流程

Repository 提供查询和常规修改；ConversationTransactions 处理输入准入与跨表变更；IncrementalOutput 累计流式文本，树操作负责复制历史及删除关联记录。

`listMessageParts(sessionId, { runId })` 可只读取一次运行的消息部件；先按会话和运行过滤，再应用消息、位置与数量限制。Goal 续跑保护通过此入口读取本轮结果，不复制整个历史中的工具正文。

`forkSessionWithHistory` 复制输入时会删除只属于原插件实例的宿主字段；如果因此移除了字段，就保留 `approvalInstructionSource: "external"`，后续再分叉也保留该标记。自动审批据此区分真正的人类指令和复制的外部内容，普通人类输入不增加此标记。

`listEvents({ afterSeq, sessionId, limit })` 从 SQLite 按序读历史，并合并本进程尚未提交的事件和临时会话事件。有限查询只保留当前页，未设置数量上限的查询仍可读取全部匹配记录。活动摘要按会话和事件类型查找最近的提醒游标。

事件服务通过 `afterCommit` 在提交成功后发布可读位置，回滚时丢弃通知。会话树删除和归档清理通过 `onHistoryRemoved` 告知受影响的会话 ID、移除的最大序号与原因，以便订阅者丢弃旧页或刷新快照。

`includeGlobal: false` 在分页前排除无关全局事件，只匹配指定会话及包含它的删除通知；未指定会话时返回空结果。默认值保留可信调用原有全局事件语义。删除通知的限权视图由 server 事件出口整理，本仓库仍保留完整事实。

## 状态归属

当前会话记录位于共享内存状态，持久内容通过 ChatPersistence 写入 SQLite；临时会话使用内存保存。

原生生成图片的字节存放在完整消息部件中。更新和替换会话记录时发布的事件只有图片状态、身份和尺寸，复制历史只保留已确认的图片。

## 主要文件

| 文件 | 主要接口或用途 |
| --- | --- |
| [commands.ts](./commands.ts) | `AdmitPromptInput`、`AdmitPromptAttachmentInput`、`AdmitPromptWithRunInput` 等 |
| [conversation-repository.ts](./conversation-repository.ts) | `ConversationRepositoryOptions`、`ConversationRepository` |
| [conversation-transactions.ts](./conversation-transactions.ts) | `AdmitPromptTransactionInput`、`ConversationTransactionTestHooks`、`ConversationTransactionsOptions` 等 |
| [conversation-tree-operations.ts](./conversation-tree-operations.ts) | `forkSessionWithHistory`、`deleteSessionTree` |
| [incremental-output.ts](./incremental-output.ts) | `IncrementalOutputOptions`、`IncrementalOutput` |
| [index.ts](./index.ts) | 汇总本分类的接口 |
| [query-models.ts](./query-models.ts) | `SessionStateSnapshot` |

## 测试与维护

围绕输入和消息的记录、命令、查询模型及事务放在一起，数据库机制放在 database。

测试放在所属分类同层的 `__test__/`；覆盖多个子分类的测试放在共同上层的 `__test__/`。迁移时同步导入、公开入口、资源地址和文档。
普通直连发送在 [conversation-transactions.ts](./conversation-transactions.ts) 里将输入、受理回执和新运行一起保存。回执只记录输入、会话、运行和原内容的指纹，独立于可以编辑的消息历史。
