# 已有运行能力与后台任务

| 文件 | 用途 |
| --- | --- |
| [runtime-resource.ts](./runtime-resource.ts) | `RuntimeResource` 只读查询运行默认值、命令目录、模型、Agent persona、技能和会话 MCP 状态 |
| [job-resource.ts](./job-resource.ts) | `JobResource` 查询、读取、等待、输入和取消后台任务及子任务 |
| [maintenance-resource.ts](./maintenance-resource.ts) | `MaintenanceResource` 获取服务、存储、诊断与用量，并执行备份和清理。可信桌面页面使用原会话连接读取获准的维护数据 |

`client.runtime.getDefaults` 调用 `GET /runtime/defaults`，从 daemon 读取全局或指定工作目录的运行默认值。`client.runtime.listCommands` 调用 `GET /commands`，返回指定目录的命令说明。模板条目带技能引用，会话条目由调用方映射到界面动作或对应的会话方法。调用方可结合模型、Agent persona、技能和会话 MCP 状态选择合适的运行能力。

`client.jobs.list({ sessionId })` 返回 `{ jobs, errors }`。read/wait/send/cancel 使用快照中的完整 `JobTarget`；Agent target 包含 kind、jobId、runId，其余任务包含 kind、jobId。send 可以返回新一轮输入的接纳回执。任务状态保存在 daemon，SDK 不建立本地任务执行器。

`client.maintenance` 读取 daemon 报告的状态，备份和清理也由 daemon 执行。`prepareRestart()` 与 `prepareRootMigration()` 等到原 daemon 确认准备状态。可信桌面主进程随后按本机进程和数据根的实际状态执行重启或迁移，文件选取留在桌面。

新增只读能力描述或任务操作放对应文件，测试放本目录的 `__test__/`。项目与 Git、持久终端使用各自的 SDK 资源。 [项目与 Git](../workspace/README.md) · [终端](../terminal/terminal-resource.ts) · [测试](./__test__)
