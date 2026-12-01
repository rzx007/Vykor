# 按资源划分的 HTTP 路由

按会话、项目、模型、渠道、设置等资源组织接口入口。

## 入口与流程

路由读取请求，使用协议解析器校验参数，调用窄范围的应用服务，再通过映射函数生成响应或错误。

`GET /runtime/defaults` 读取全局或指定工作目录的运行默认值。响应包括模型、提供商、审批与工作模式、轮数上限、推理展示和插件开关。`GET /commands` 返回指定目录的命令说明及可引用的技能模板。

## 状态归属

`ordinary-prompt.ts` 从已授权项目或会话受理普通文本，按原输入和内容指纹核对持久回执。`ordinary-session-creation.ts` 负责确认原项目、持有创建期间的并发锁并调用目录准备，创建事实由 SessionRepository 随会话提交。运行控制和审批仍走原有路由，限权入口在派发前检查会话及实际目标。

请求数据属于当前调用；会话和运行状态由应用服务维护，路由不直接接管存储。

`ordinary-session-operations.ts` 为普通凭据提供输入目录、上下文用量、改名、置顶、会话配置、持久分支、归档和删除。请求指明会话或已获准的项目，daemon 用保存的会话和项目解析工作目录。写入核对库身份，仅接受各动作定义的字段。归档或删除前读取真实子会话关系，结果只返回调用者有权看到的记录。工作流路由还核对编排和原执行的归属。Goal、最新消息编辑和压缩沿用原领域服务，限权入口在派发前重新检查凭据。

普通凭据明确获准 `readDesktopExtensions` 后可读 `/plugins/desktop` 和指定版本资源。返回前复核凭据及读取期间的安装目录变化。专用 `/plugins/desktop/revisions` 先接入后台事件流，再报告当前修订。此连接只交付 `{ revision }` 和 SSE 心跳，到期或撤销时关闭。

`GET /session-sidebar/activity` 订阅已获准会话的活动摘要。后台先接入实时通知，再查询当前会话、最近运行、目标及待处理审批，返回同一库的基线和此后的变化。删除通知仅包含该连接此前已核实的会话。断线后从当前基线补收状态，撤权时关闭流。

事件流仅在 HTTP 下游请求读取时才取下一条应用事件，字节流不提前排队。空闲读取等待事件或 15 秒心跳，等待中的单条事件请求跨心跳复用，而且只注册一次完成处理；每次读取最多保留一个可清理的心跳计时器和唤醒回调，没有读取需求时不发送心跳。应用订阅超限会立即使响应流报错并清理连接、等待、计时器和取消监听，客户端从最后实际应用的事件恢复。

## 主要文件

| 文件 | 主要接口或用途 |
| --- | --- |
| [attachment.ts](./attachment.ts) | `AttachmentRouteService`、`createAttachmentRoutes`、`contentDisposition` |
| [auth.ts](./auth.ts) | `AuthRoutesContext`、`createAuthRoutes` |
| [background-shell.ts](./background-shell.ts) | `BackgroundShellRoutesContext`、`createBackgroundShellRoutes` |
| [browser-host.ts](./browser-host.ts) | 注册本机桌面浏览器流，转交操作审批与结果 |
| [computer-host.ts](./computer-host.ts) | 本机 Computer 桥认证，接收可信输入、真人审批、派发复核和限额内的操作结果 |
| [desktop-host-stream.ts](./desktop-host-stream.ts) | Desktop 私有事件流，处理队列上限、心跳和断线清理 |
| [channel-control.ts](./channel-control.ts) | `ChannelControlRoutesContext`、`createChannelControlRoutes` |
| [channel.ts](./channel.ts) | `createChannelRoutes` |
| [events.ts](./events.ts) | `HttpEventHub` |
| [facts.ts](./facts.ts) | `FactsRoutesContext`、`createFactsRoutes` |
| [git.ts](./git.ts) | `GitRoutesContext`、`createGitRoutes` |
| [job.ts](./job.ts) | `createJobRoutes` |
| [maintenance.ts](./maintenance.ts) | `createMaintenanceRoutes` |
| [marketplace.ts](./marketplace.ts) | `createMarketplaceRoutes` |
| [mcp.ts](./mcp.ts) | `McpRoutesContext`、`createMcpRoutes` |
| [memory.ts](./memory.ts) | `MemoryRoutesContext`、`createMemoryRoutes` |
| [notes.ts](./notes.ts) | `createRetiredNotesRoutes` 为旧客户端返回 `410 notes_moved` |
| [permission.ts](./permission.ts) | `PermissionRoutesContext`、`createPermissionRoutes` |
| [project.ts](./project.ts) | `createProjectRoutes` |
| [run-execution.ts](./run-execution.ts) | `RunExecutionRoutesContext`、`createRunExecutionRoutes` |
| [schedules.ts](./schedules.ts) | `ScheduleRoutesContext`、`createScheduleRoutes` |
| [service.ts](./service.ts) | `ServiceRoutesContext`、`createServiceRoutes` |
| [session-goal.ts](./session-goal.ts) | `createSessionGoalRoutes` |
| [session-activity.ts](./session-activity.ts) | 投影普通侧栏活动并核对会话范围 |
| [session-files.ts](./session-files.ts) | `SessionFileRouteService`、`createSessionFileRoutes`：会话工作区目录、信息、文本和文件搜索的五个只读 GET 入口 |
| [session-plugin-apps.ts](./session-plugin-apps.ts) | `createSessionPluginAppsRoutes` |
| [session-utility.ts](./session-utility.ts) | `SessionUtilityRoutesContext`、`createSessionUtilityRoutes` |
| [session.ts](./session.ts) | `SessionRoutesContext`、`createSessionRoutes` |
| [system.ts](./system.ts) | `SystemRoutesContext`、`createSystemRoutes` |
| [terminal.ts](./terminal.ts) | `TerminalHttpEventHub`、`createTerminalRoutes` |

历史展示记录的读取路由保留在本目录，与当前应用操作分开处理。

会话文件路由挂在 `/sessions/:sessionId/files`，只接收相对路径和协议规定的查询参数，拒绝重复参数与未知字段。路由把请求取消信号单独传给应用服务；应用决定实际目录、读取权限和操作上限，HTTP 层不创建 Agent。文件错误返回稳定的 `{ code, message }`，未知异常隐藏内部细节；未接入文件服务的宿主返回 501，能力列表也不声明 `sessionFiles`。

## 测试与维护

新接口放入对应资源文件，复杂业务放到 application，响应形状转换放到 mappers。

测试放在本分类同层的 `__test__/`；覆盖多个子分类的测试放在共同上层的 `__test__/`。迁移文件时同步导入、公开入口和文档链接。
