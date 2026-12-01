# 会话与事件资源

访问会话生命周期、附件及事件流，CLI、TUI、Desktop 和第三方共享这些资源。 [产品接入](../../../../../docs/product-surface-integration.md)

## 主要文件

| 文件 | 主要导出 |
| --- | --- |
| [attachment-resource.ts](./attachment-resource.ts) | `AttachmentResource` |
| [event-resource.ts](./event-resource.ts) | `EventResource` |
| [session-resource.ts](./session-resource.ts) | `createPromptRequestId`、`SessionResource` |

## 入口与处理步骤

`VykorClient` 将本目录的三个资源分别以 `sessions`、`attachments`、`events` 暴露，主要实现见上表。

调用方创建和配置 Session、提交与排队 Input、控制 Run、查询 Goal 与历史/结果/用量，或上传和读取附件。资源接口构造 HTTP 请求并返回 daemon 的记录。`events` 提供历史查询和 SSE 订阅，状态模块负责快照与事件合并。Desktop 的附件维护与工作树清理由对应桌面功能负责。 [附件维护](../../../../../apps/desktop/src/main/features/attachment/attachment-storage-resource.ts) · [工作树绑定](../../../../../apps/desktop/src/main/features/settings/worktree-binding-resource.ts)

提交、编辑和 resume 都只接受显式 `outputSchema`，发送前检查服务端 `structuredDelivery` 能力。metadata/runMetadata 中的同名字段是服务端记录快照，新请求使用时明确拒绝。resume 沿用原合同，显式字段只能重复原 schema。

## 状态放在哪里

Session、Input、Run、Message、Goal、附件和事件游标由 daemon 保存；同步视图由调用方的状态模块保管。

## 新代码与测试

与本目录职责一起修改的代码放在这里；跨分类的公共入口由上层目录组织。

测试位于 [`__test__/`](./__test__)；只覆盖下级分类的测试放在对应分类的 `__test__/`。

`session-read-resource.ts` 提供 `client.session.list(input, { signal })`、`client.session.search(input, { signal })` 和 `client.session.projects({ signal })`。列表和搜索委托同目录的原资源。普通凭据请求先探测限权能力，项目元数据只返回获准范围。

`client.session.subscribe({ sessionID, signal })` 用已鉴权的库 ID 跟踪同一会话库，委托 [sync.ts](../../state/sync.ts) 核对原始快照、合并实时事件和处理断流。错误会话或游标落后的恢复快照会维持 `reconnecting`，收到有效快照才报告 `connected`。返回视图包含消息、片段、输入、执行和审批状态。片段详情和已提交生成图片的原文通过 `client.session.messagePart({ sessionID, messageID, partID }, { signal })` 按需读取。

目标删除事件移除会话后，订阅抛出状态为 404 的 `VykorApiError`，调用方清除旧视图；主动取消仍正常结束。首次读取失败由调用方提供重试入口，已经开始的断线恢复继续沿用同步模块。
普通会话对象式入口放在 [session-read-resource.ts](./session-read-resource.ts)。它复用传输和会话订阅，提交和创建返回后台回执。队列、停止及审批委托现有资源。页面持有持久请求和草稿。
