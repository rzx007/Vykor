# 会话与事件资源

访问会话生命周期、附件及事件流，CLI、TUI、Desktop 和第三方共享这些资源。 [产品接入](../../../../../docs/product-surface-integration.md)

## 主要文件

| 文件 | 主要导出 |
| --- | --- |
| [attachment-resource.ts](./attachment-resource.ts) | `AttachmentResource` |
| [event-resource.ts](./event-resource.ts) | `EventResource` |
| [session-resource.ts](./session-resource.ts) | `createPromptRequestId`、`SessionResource` |
| [session-access-resource.ts](./session-access-resource.ts) | 管理连接申领、核对、撤销普通凭据和关闭原文档的会话范围 |
| [session-read-resource.ts](./session-read-resource.ts) | `SessionReadResource`，公开的 `client.session` 资源 |

## 入口与处理步骤

`VykorClient` 将本目录的三个资源分别以 `sessions`、`attachments`、`events` 暴露，主要实现见上表。

`client.session` 对普通凭据开放模型、输入目录和用量读取，以及改名、置顶、配置、持久分支、归档、删除、最新消息编辑、压缩、Goal 和工作流。每个方法用对象参数指定真实目标，第二个参数传取消信号。SDK 自动绑定原库身份并补齐后台校验字段，调用方只传业务参数。可用操作从 `writeAccess()` 查询。

调用方创建和配置 Session、提交与排队 Input、控制 Run、查询 Goal 与历史、结果和用量，或上传和读取附件。资源接口构造 HTTP 请求并返回 daemon 的记录。`events` 提供历史查询和 SSE 订阅，状态模块负责快照与事件合并。附件维护和独立工作目录清理都通过 SDK 交给 daemon。 [附件维护](./attachment-resource.ts) · [项目资源](../workspace/README.md)

提交、编辑和 resume 都只接受显式 `outputSchema`，发送前检查服务端 `structuredDelivery` 能力。metadata/runMetadata 中的同名字段是服务端记录快照，新请求使用时明确拒绝。resume 沿用原合同，显式字段只能重复原 schema。

## 状态放在哪里

Session、Input、Run、Message、Goal、附件和事件游标由 daemon 保存；同步视图由调用方的状态模块保管。

## 新代码与测试

与本目录职责一起修改的代码放在这里；跨分类的公共入口由上层目录组织。

测试位于 [`__test__/`](./__test__)；只覆盖下级分类的测试放在对应分类的 `__test__/`。

`session-read-resource.ts` 提供 `client.session.list(input, { signal })`、`client.session.search(input, { signal })` 和 `client.session.projects({ signal })`。列表和搜索委托同目录的原资源。普通凭据请求先探测限权能力，项目元数据只返回获准范围。

`client.session.subscribe({ sessionID, signal })` 用已鉴权的库 ID 跟踪同一会话库，委托 [sync.ts](../../state/sync.ts) 核对原始快照、合并实时事件和处理断流。错误会话或游标落后的恢复快照会维持 `reconnecting`，收到有效快照才报告 `connected`。返回视图包含消息、片段、输入、执行和审批状态。片段详情和已提交生成图片的原文通过 `client.session.messagePart({ sessionID, messageID, partID }, { signal })` 按需读取。

`subscribe({ sessionID, signal, textDeltaBatchMs })` 可在合并连续文本和思考增量前等待指定的毫秒数。每批增量更新包含合并后的会话视图和最后一条实际应用的增量事件。省略 `textDeltaBatchMs` 时逐条交付。 [批处理规则](../../state/README.md)

`client.session.waitForRun({ sessionID, runID }, { signal })` 复用同一限权订阅。它返回指定 Run 的终态和该 Run 的可见消息与摘要片段。需要片段详情时，用 `messagePart` 读取。取消信号会结束等待并以取消原因拒绝 Promise。需要停止后台执行时，调用 `interrupt({ sessionID, expectedRunId: runID })`。

`client.session.messagePartImage({ sessionID, messageID, partID, agent? }, { signal })` 按三个已保存的 ID 读取成功 Read 工具结果中的图片，返回含图片类型和长度的原始 `Response`。此方法需要普通限权凭据和 `scopedSessionReads` 能力版本 3，版本不足时返回 426。Agent 子会话需传入 `agent: { parentSessionID, taskID }`，daemon 核对父会话、任务和子会话的关系。

目标删除事件移除会话后，订阅抛出状态为 404 的 `VykorApiError`，调用方清除旧视图；主动取消仍正常结束。首次读取失败由调用方提供重试入口，已经开始的断线恢复继续沿用同步模块。
普通会话对象式入口放在 [session-read-resource.ts](./session-read-resource.ts)。它复用传输和会话订阅，提交和创建返回后台回执。队列、停止及审批委托现有资源。页面持有持久请求和草稿。

普通接口采用对象参数：`client.session.prompt({ sessionID, text })`、`rename({ sessionID, title })`、`createTemporary({ sessionID, projectId })` 等无需传 `libraryID` 或 `clientID`。SDK 在获授权的元数据读取中绑定原会话库；后续普通写入沿用原身份，daemon 仍负责最终授权和记录核验。临时调用还核对原客户端归属，重启或归属更换后不会把旧 `unknown` 请求重建为空会话。四个临时方法仍要求 `auxiliarySessions` 版本 2，Agent 读取不依赖 Electron。

需要刷新后恢复的调用，先用 `await client.session.prepare(input, { signal, temporary: true })` 捕获 SDK 恢复记录（持久调用省略 `temporary`）。调用方保存返回的完整对象，再交给原方法。SDK 先核实当前连接所属的库，再与原记录比较。记录来自其他库时，只拒绝该请求，当前连接仍可使用。`recovery` 由 SDK 生成和解析，保存原库、临时归属及稳定请求 ID。所有 HTTP 业务请求都会剥离此字段。`prompt` / `fork` 未显式提供 ID 时沿用恢复记录里的 ID，提供原 ID 时优先使用。普通一次调用无需 `prepare`。旧持久化对象中的内部身份字段在 SDK 的集中恢复读取处兼容。

```ts
const request = await client.session.prepare({ sessionID, text: "你好" })
// 将整个 request 保存成功后再发；刷新后读回同一对象核对或重试。
await client.session.prompt(request)
```

`prepare` 只读取连接身份、生成恢复记录，不创建会话或派发消息。凭据继续只在连接内存，恢复记录不是授权凭据。`writeAccess` / 订阅视图的身份事实仍供已有草稿分区和宿主接线使用，不要求普通业务手工传递它们。

`client.session.create(input, { signal })` 允许传项目 ID、工作位置、模型、推理强度和会话模式。daemon 由获准项目解析工作目录，并检查显式模式是否超过工作区策略。`client.session.prompt(input, { signal })` 接收结构化 `items`、附件草稿、交互呈现和宿主确认的 App 上下文引用。带这些新增字段的创建、发送和核对需要同名能力版本 2。纯文本发送和默认创建仍可与版本 1 配合。

`client.attachments.uploadDraft({ draftID, displayName, body }, { signal })` 把上传资产绑定到调用凭据下的草稿。发送传入按附件顺序排列的 `attachmentDraftIDs`。`getScoped` 和 `downloadScoped` 读取当前凭据的草稿附件或指定会话里的可见附件。带 Agent 目标时另核对父会话、任务和子会话。`discardDraft` 只清理当前凭据的未引用草稿资产。

上传响应丢失时，调用 `draftStatus({ draftID }, { signal })` 核对原上传。它返回 `unknown`、`uploading`、`failed`、`discarded` 或携带 `asset` 的 `ready`。查询和 `discardDraft({ draftID }, { signal })` 需要 `ordinarySessionPrompt` 能力版本 3；旧的 `discardDraft({ assetID })` 仍返回被删除的资产。同一草稿的并发或重复上传只保留一个 ready 资产，daemon 按原文件名、声明类型和完整字节摘要核对重传；冲突返回 409。`failed` 可显式重试，`discarded` 不可复活。凭据更换、到期、撤销或 daemon 重启后不继承旧草稿；调用方保留原凭据和本地文件，结果未核实时先查询再决定是否重传。

`client.session.activity({ signal })` 先报告当前凭据获准的会话摘要，再报告运行、目标、审批和会话目录的变化。连接中断后重新读取基线。每次更新包含已核实的会话库 ID 和游标。调用方切换凭据或关闭窗口时取消原请求，收到新基线后更新侧栏状态。
