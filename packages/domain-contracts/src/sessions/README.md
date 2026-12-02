# 会话、运行与消息记录

定义项目、会话、输入、消息片段、执行记录和事件等共用数据，也提供安全读取运行配置及模型元数据的函数。

| 文件 | 用途 |
| --- | --- |
| [index.ts](index.ts) | `@vykor/domain-contracts/sessions` 汇总入口 |
| [records.ts](records.ts) | 记录类型、事件版本和默认存储方式 |
| [model-metadata.ts](model-metadata.ts) | 读取重试、生成归属、用量完整性，以及收尾工具元数据 |
| [runtime-config.ts](runtime-config.ts) | 运行配置类型、`metadata.runtime` 校验与版本读取 |
| [project-management.ts](project-management.ts) | 管理连接项目可用性及 Git 分支的查询结果 |
| [project-git-settings.ts](project-git-settings.ts) | 项目的 Git 探测结果与提交身份设置 |
| [runtime-discovery.ts](runtime-discovery.ts) | daemon 返回的运行默认值、命令目录、Hook 条目和供应商连接测试结果 |
| [settings-transfer.ts](settings-transfer.ts) | 非机密配置导入导出及输出样式 |
| [event-scope.ts](event-scope.ts) | 历史查询和实时订阅共用的会话范围匹配；可信调用包含全局事件，限权调用只匹配本会话及包含它的删除通知 |
| [ordinary-access.ts](ordinary-access.ts) | 普通凭据字段、具名操作、普通工具的范围，以及从审批记录读取桌面回复目标。实际会话归属仍由 daemon 验证 |

另有 `@vykor/domain-contracts/sessions/records`、`sessions/model-metadata`、`sessions/runtime-config` 公开入口。调用方按类型读写记录，读取模型片段时用 `isCommittedModelPart` 排除未确认或已被替代的内容，读取配置时用 `readRuntimeMetadata` 验证字段。

本目录不运行 Agent，也不打开 SQLite。会话状态、运行记录和配置版本由消费方管理，函数只返回读取或整理后的数据。新增会话契约放本目录，测试建议放同层 `__test__/`。

历史会话中的 `replyStyle` 在读取时忽略；它不再是可写的会话配置字段。
