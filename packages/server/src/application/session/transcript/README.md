# 会话记录投影与事件发布

把执行变化转换为持久消息和可订阅事件，并整理会话引用的文本。

## 入口与流程

投影器接收执行消息与部件变化，更新会话记录；事件发布器从已提交记录推进通知；图片元数据与会话摘要辅助函数提供展示所需信息。

## 状态归属

消息、部件和事件事实保存在会话存储中，投影过程中的关联信息由投影器管理。

工具完成事件中的类型化 `resultRef` 写入受控 `resultRef` 与 `toolResultReferenceVersion: 1` 元数据，供关闭数据库并重新加载后恢复补读引用。自由工具元数据里的同名字段会被过滤，不能伪造宿主引用。

Codex 原生生图按会话、执行和模型尝试保存消息部件。生成开始时写入等待状态，收到模型确认的完整图片后写入原图。消息列表和事件只发送状态，原图校验通过后由消息部件详情返回。

Read 图片读取从已查询的成功工具结果取得宿主文件引用，使用当前 daemon 的数据根重定位历史路径。读取从同一已打开文件完成，检查实际字节、尺寸和帧数，字节最多读取 10 MiB 加一个探针。会话记录保存路径、媒体类型及可选字节长度。预览返回当次核实的文件字节，请求前发生的同长度替换需要原始摘要或存档才能核实。

## 主要文件

| 文件 | 主要接口或用途 |
| --- | --- |
| [session-conversation-context.ts](./session-conversation-context.ts) | `ConversationContextCatalogStore`、`conversationContextCatalog` |
| [session-event-publisher.ts](./session-event-publisher.ts) | `SessionEventCursor`、`SessionEventSink`、`SessionEventPublisher` |
| [session-execution-projector.ts](./session-execution-projector.ts) | `SessionExecutionProjector`，保存真实进程事实；`ExecutionInfo`、`DetachedProcessRuntime` |
| [transcript-image-metadata.ts](./transcript-image-metadata.ts) | `recordValue`、`generatedImageAssets` |
| [native-generated-image.ts](./native-generated-image.ts) | 校验已完成且未被替代的原生生成图片 |
| [read-tool-image.ts](./read-tool-image.ts) | 核对 Read 图片来源并限量读取文件 |
| [transcript-projection.ts](./transcript-projection.ts) | `ActiveTranscriptProjectionState`、`AppliedTranscriptStreamEvent`、`SessionTranscriptProjection` |

## 测试与维护

执行结果转写、事件发布与摘要提取放在这里；通用导出和文本回退算法放在 src/session。

测试放在本分类同层的 `__test__/`；覆盖多个子分类的测试放在共同上层的 `__test__/`。迁移文件时同步导入、公开入口和文档链接。


## 共用执行核心（阶段 A）

SessionExecutionProjector 只订阅真实 process 事件并同步已有持久任务；child 的创建、轮次绑定、完成与关闭统一由 DaemonAgentEventProjector 投影。这里不保存 child 执行镜像。

终态保存失败时，把不可变 execution/output、原 durableTaskId 与 cause 保存到现有 Projection Settlement。明确使用 `process-terminal:<execution.id>`、序号 1 和 `retry-terminal-projection`；进程投影重试与 daemon 启动均调用原恢复函数，只写原任务结果，不启动新进程。
