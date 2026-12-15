# 按资源划分的 HTTP 路由

按会话、项目、模型、渠道、设置等资源组织接口入口。

`GET /capabilities` 用于协议握手，只读取已知的功能和限制。Windows 的 WSL 检查经 `/settings/runtime-environment` 的运行环境设置和检查入口执行。

`system.ts` 的 `POST /providers/connection-test` 使用 daemon 已保存的连接校验选定模型，`GET /providers/connection-test` 返回仍有效的验证摘要。两者需要管理连接，普通会话凭据不能访问。

`GET /providers/default-model` 返回当前默认模型、可用模型和版本。`PATCH /providers/default-model` 检查该版本及模型能力，再保存选定模型或推理强度。两个入口都需要管理凭据。

`POST /providers/:id/removal` 使用同一版本核对确认中的连接，经管理凭据将默认模型调整和供应商断开或删除交给 daemon。

## 入口与流程

路由读取请求，使用协议解析器校验参数，调用窄范围的应用服务，再通过映射函数生成响应或错误。

`GET /runtime/defaults` 读取全局或指定工作目录的运行默认值。响应包括模型、提供商、审批与工作模式、轮数上限、推理展示和插件开关。`GET /commands` 返回指定目录的命令说明及可引用的技能模板。

`GET /sessions/:sessionId/messages/:messageId/parts/:partId/image` 用普通限权凭据读取已保存的成功 Read 图片。daemon 按三个 ID 查询片段，读取前后核对会话查看权限并检查图片引用是否仍相同。查询参数仅接受 Agent 的父会话 ID 与任务 ID。成功时返回图片字节、媒体类型和长度，响应禁止缓存。记录或文件不可用时返回 404，超过预览预算时返回 413，格式不受支持时返回 415。

定时任务写入沿用管理连接。`PATCH /schedules/tasks/:id` 核对 `expectedUpdatedAt`。`POST /schedules/tasks/:id/run` 持久化受理记录后返回 202，`GET /schedules/tasks/:id/run-requests/:requestId` 核对相同库和任务的请求。`not_received` 表示查询时尚未受理，原 POST 仍可能在途，因此再发时必须沿用同一个标识。已受理的运行可以仍在排队，实际结果以运行记录为准。

 只覆盖指定项目的桌面窗口修改或立即运行独立任务时，daemon 核对任务的执行级别是否符合项目的当前设置。暂停、查询原请求和删除仍可用。运行历史、未读状态和活动流从原始执行项目判断归属，工作树另建的会话不改变这份记录。早期记录用仍可读取的会话核对归属。

## 状态归属

`ordinary-prompt.ts` 从已授权项目或会话受理普通文本，按原输入和内容指纹核对持久回执。`ordinary-session-creation.ts` 负责确认原项目、持有创建期间的并发锁并调用目录准备，创建事实由 SessionRepository 随会话提交。运行控制和审批仍走原有路由，限权入口在派发前检查会话及实际目标。

`POST /permissions/:id/reply` 核对凭据、会话库以及 daemon 保存的审批与 Run。可信桌面页面可提交受管理 Run 的一次性工具答复。子会话的审批由父会话展示时，提交父会话 ID 和原子 Run ID，daemon 复核当前归属。插件 App 审批还需通过原 App 操作的实时检查。电脑输入审批由私有宿主核对实际目标和授权。

请求数据属于当前调用；会话和运行状态由应用服务维护，路由不直接接管存储。

`auxiliary-sessions.ts` 通过普通凭据创建、核对和销毁临时聊天及侧聊，不要求 Desktop 字段。`auxiliarySessions` 能力版本 2 要求四个临时入口携带原 `clientID` 和 `libraryID`，避免换凭据、重启或关闭后的旧请求创建新空聊天。客户端身份由 daemon 从凭据核实，页面传入的字段只用于核对原目标。临时树删除与客户端过期清理共用原记录和真实 Agent 关系检查；私有创建标记不会进入会话快照或事件响应。

`ordinary-session-operations.ts` 为普通凭据提供输入目录、上下文用量、改名、置顶、会话配置、持久分支、归档和删除。请求指明会话或已获准的项目，daemon 用保存的会话和项目解析工作目录。写入核对库身份，仅接受各动作定义的字段。归档或删除前读取真实子会话关系，结果只返回调用者有权看到的记录。工作流路由还核对编排和原执行的归属。Goal、最新消息编辑和压缩沿用原领域服务，限权入口在派发前重新检查凭据。

会话配置在同一个处理器中核对目标会话和请求参数，再保存所选模式。授权覆盖整个会话库的桌面窗口可以单独切换当前会话的批准方式。项目受限桌面窗口与普通凭据修改批准方式时受工作区档位限制。向已获准的会话发送消息时使用该会话保存的批准方式，普通会话的工具范围仍在派发时核对。旧会话的只读限制在读取时兼容。新建会话时校验实际模型、服务商和推理强度，明确拒绝的请求不进入创建流程。

普通凭据明确获准 `readDesktopExtensions` 后可读 `/plugins/desktop` 和指定版本资源。返回前复核凭据及读取期间的安装目录变化。专用 `/plugins/desktop/revisions` 先订阅插件安装记录的更新，再读取当前版本号。此连接只交付 `{ revision }` 和 SSE 心跳，到期、撤销或 daemon 关闭时断开。插件修订不写入会话数据库。

`POST /plugins/archive/preview` 和 `POST /plugins/archive/install` 接收 `multipart/form-data`。`archive` 是最多 100 MiB 的 ZIP、TAR、TAR.GZ 或 TGZ 文件，`metadata` 是包含 `cwd` 的 JSON 文本。安装还需提供 `expectedArchiveDigest` 和 `approvedPermissions`，来源替换确认使用 `allowSourceChange`。daemon 为本次请求创建临时文件，校验完成后清理。受项目限制的桌面凭据只能提交授权项目路径，安装写入前再次核对授权。

`GET /session-sidebar/activity` 订阅已获准会话的活动摘要。`GET /schedules/activity` 对定时运行使用同一恢复流程。后台先接入实时通知，再读取当前基线及其游标。重连时按 `Last-Event-ID` 中的库 ID 和事件序号分页补发获准的提醒，随后发送基线以及游标之后的实时变化。持有写入权的进程在数据库旁保存已预留的序号上限。同一数据库原地回退时保留该文件，后续进程继续用更高的序号，重连可补读多次启动间的事件。不同库各自建立基线。删除通知仅包含该连接此前已核实的会话，撤权时关闭流。

事件流仅在 HTTP 下游请求读取时才取下一条应用事件，字节流不提前排队。空闲读取等待事件或 15 秒心跳，跨心跳复用同一次读取。持久事件积压时沿当前连接分页补读。

`GET /events/stream` 同时指定 `sessionId` 与 `recovery=snapshot-v1` 时，允许发送不带 `id` 的 `resync_required` 控制帧，内容为 `{ sessionId, through }`。客户端从 `GET /sessions/:sessionId/state` 读取同库、同会话且游标覆盖 `through` 的快照，先用 `GET /events` 补齐截至快照游标的已保存事件，再沿原连接处理未覆盖的帧。补读和恢复开流都核验会话权限，指定的 `libraryID` 与当前库不符时返回 409。控制帧也要通过当前权限核验。原始流和全局流仍只发送事件记录。

## 主要文件

| 文件 | 主要接口或用途 |
| --- | --- |
| [attachment.ts](./attachment.ts) | `AttachmentRouteService`、`createAttachmentRoutes`、`contentDisposition` |
| [auth.ts](./auth.ts) | `AuthRoutesContext`、`createAuthRoutes` |
| [auxiliary-sessions.ts](./auxiliary-sessions.ts) | 普通临时聊天和侧聊的创建、核对与销毁 |
| [background-shell.ts](./background-shell.ts) | `BackgroundShellRoutesContext`、`createBackgroundShellRoutes` |
| [browser-host.ts](./browser-host.ts) | 注册本机桌面浏览器流，转交操作审批与结果 |
| [computer-host.ts](./computer-host.ts) | 本机 Computer 桥认证，接收可信输入、真人审批、派发复核和限额内的操作结果 |
| [desktop-host-stream.ts](./desktop-host-stream.ts) | Desktop 私有事件流，处理队列上限、心跳和断线清理 |
| [environment-settings.ts](./environment-settings.ts) | 管理连接读取与保存运行环境，按后台实际路径检查环境和权限 |
| [channel-control.ts](./channel-control.ts) | `ChannelControlRoutesContext`、`createChannelControlRoutes` |
| [channel.ts](./channel.ts) | `createChannelRoutes` |
| [events.ts](./events.ts) | `HttpEventHub` |
| [facts.ts](./facts.ts) | `FactsRoutesContext`、`createFactsRoutes` |
| [git.ts](./git.ts) | 针对当前会话的 Git 状态与改动查询。受限桌面连接只能读取已核实的项目仓库或受管独立目录 |
| [job.ts](./job.ts) | `createJobRoutes` |
| [maintenance.ts](./maintenance.ts) | `createMaintenanceRoutes` |
| [marketplace.ts](./marketplace.ts) | `createMarketplaceRoutes` |
| [mcp.ts](./mcp.ts) | `McpRoutesContext`、`createMcpRoutes` |
| [mcp-configuration.ts](./mcp-configuration.ts) | `createMcpConfigurationRoutes`。本机管理客户端通过 `/mcp/configuration` 读取与修改全局 MCP 配置。写入与运行时核对沿用应用服务。 |
| [memory.ts](./memory.ts) | `MemoryRoutesContext`、`createMemoryRoutes` |
| [notes.ts](./notes.ts) | `createRetiredNotesRoutes` 为旧客户端返回 `410 notes_moved` |
| [permission.ts](./permission.ts) | `PermissionRoutesContext`、`createPermissionRoutes` |
| [personalization-settings.ts](./personalization-settings.ts) | 用登记项目读取指令、记忆和整理状态，核对读到的原配置后保存 |
| [project.ts](./project.ts) | 管理连接登记项目，读取目录与 Git 分支，切换或新建分支 |
| [task-worktrees.ts](./task-worktrees.ts) | 按项目授权列出独立工作目录，标记和清理指定目录 |
| [run-execution.ts](./run-execution.ts) | `RunExecutionRoutesContext`、`createRunExecutionRoutes` |
| [schedules.ts](./schedules.ts) | `ScheduleRoutesContext`、`createScheduleRoutes` |
| [service.ts](./service.ts) | 上下文及插件等平台请求。归档和 Git 来源安装在提交前检查原桌面连接和目标目录 |
| [session-goal.ts](./session-goal.ts) | `createSessionGoalRoutes` |
| [session-activity.ts](./session-activity.ts) | 投影普通侧栏活动并核对会话范围 |
| [session-files.ts](./session-files.ts) | `SessionFileRouteService`、`createSessionFileRoutes`：会话工作区目录、信息、文本和文件搜索的五个只读 GET 入口 |
| [session-plugin-apps.ts](./session-plugin-apps.ts) | `createSessionPluginAppsRoutes` |
| [session-utility.ts](./session-utility.ts) | `SessionUtilityRoutesContext`、`createSessionUtilityRoutes` |
| [session.ts](./session.ts) | `SessionRoutesContext`、`createSessionRoutes` |
| [system.ts](./system.ts) | `SystemRoutesContext`、`createSystemRoutes` |
| [terminal.ts](./terminal.ts) | 终端查询、输入和事件流。桌面创建限 Main 发起，后台启动前核对原连接和目标 |

历史展示记录的读取路由保留在本目录，与当前应用操作分开处理。

会话文件路由挂在 `/sessions/:sessionId/files`，只接收相对路径和协议规定的查询参数，拒绝重复参数与未知字段。路由把请求取消信号单独传给应用服务；应用决定实际目录、读取权限和操作上限，HTTP 层不创建 Agent。文件错误返回稳定的 `{ code, message }`，未知异常隐藏内部细节；未接入文件服务的宿主返回 501，能力列表也不声明 `sessionFiles`。

## 测试与维护

新接口放入对应资源文件，复杂业务放到 application，响应形状转换放到 mappers。

测试放在本分类同层的 `__test__/`；覆盖多个子分类的测试放在共同上层的 `__test__/`。迁移文件时同步导入、公开入口和文档链接。

附件草稿从 `POST /attachments/drafts/:draftId` 进入。`ordinaryAttachmentDrafts` 在当前普通凭据的内存范围内记录上传中、成功、失败和丢弃状态；`GET` 同一路径核对结果，`POST .../discard` 可在资产 ID 尚未知时取消并留下丢弃记录。并发重传等待原导入并流式计算 SHA-256（用于核对完整字节是否相同），只返回原 ready 资产。失败后的显式重试保留原元信息，已丢弃的 ID 不再受理。撤权和取消会中止读取，取消后迟到的成功资产会被清理。历史资产仍由会话引用约束删除，长下载继续绑定凭据和请求的取消信号。跨 SDK 与 daemon 的回归放在 [附件验收](../../../../../tests/server-client/__test__/README.md)。
