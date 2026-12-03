# Daemon 资源导航

[index.ts](./index.ts) 导出公开资源类。实例还通过 `session` 和 `file` 提供普通会话的读取方法。

| 目录 | 资源与用途 |
| --- | --- |
| [channels/](./channels/README.md) | 查询渠道运行和投递状态，管理飞书接入和允许名单 |
| [configuration/](./configuration/README.md) | `PermissionResource` 查询和回复运行权限请求，`SystemResource` 管理设置、运行环境与权限检查 |
| [extensions/](./extensions/README.md) | `desktopExtensions` 读取获准扩展目录和资源，`pluginApps` 核对应用的宿主操作和回执 |
| [files/](./files/README.md) | `FilesResource` 读取会话工作区目录、文件信息、文本并查找文件或内容 |
| [knowledge/](./knowledge/README.md) | `KnowledgeResource` 查询和修改项目记忆、事实与上下文，启动记忆整理 |
| [mcp/](./mcp/README.md) | 读取和保存 MCP 配置、运行状态与授权回执 |
| [plugins/](./plugins/README.md) | 查询、安装、启停、卸载、重载插件并获取诊断 |
| [runtime/](./runtime/README.md) | `RuntimeResource` 读取已有能力，`JobResource` 观察后台任务，`MaintenanceResource` 负责 daemon 维护调用 |
| [schedule/](./schedule/README.md) | `ScheduleResource` 读写定时任务、运行请求和未读状态 |
| [session/](./session/README.md) | 会话生命周期、限权连接、附件维护和事件 |
| [skills/](./skills/README.md) | 读取官方技能市场、安装并删除技能 |
| [terminal/](./terminal/README.md) | `TerminalResource` 管理终端进程、输入、输出和事件 |
| [workspace/](./workspace/README.md) | 登记项目、核对工作区、操作 Git 分支和查看改动 |

资源负责将动作映射到 HTTP 请求；协议握手与事件连接由 transport 完成。会话及运行事实保存在 daemon，同步视图交由 state 模块维护。

新增 daemon 动作放对应分类，测试放被测分类的 `__test__/`。Desktop 独有的功能放在各自的主进程模块。 [产品接入](../../../../docs/product-surface-integration.md)
