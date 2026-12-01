# 桌面会话入口

本目录承接桌面主进程的会话、项目和后台连接请求，将结果返回给 IPC（主进程与界面之间的消息通道）。

## 主要文件与调用流程

- `ipc.ts` 注册界面可调用的入口，沿用共享请求和返回类型。
- `session-service.ts` 的 `DesktopSessionService` 获取本次调用使用的 client（向后台发请求的连接对象），然后把它和输入交给具体操作。构造时可以传入连接依赖；不传时创建 `DaemonConnectionService`，连接后从主进程接上浏览器桥。
- `daemon-connection-service.ts` 用公开 SDK 查找或启动独立后台，校验协议与数据目录，保存当前会话连接。后台声明支持浏览器桥接时，桌面才与它建立桥接。主进程的管理操作按需使用同一地址和凭据创建 HTTP 请求连接，并由每个功能决定调用哪个接口。后台重启或切换数据目录后重新连接，连接失效时通知订阅方，连接失败后允许重试。
- `project-resource.ts` 从已认证连接读取和维护桌面的项目登记；`daemon-maintenance-resource.ts` 请求后台重启或切换会话数据库。项目记录和后台进程状态由后台管理。
- `session-operations.ts` 执行会话和项目操作。分支切换、创建分支与其他方法一样显式接收 client；Git 等待结束后仍用本次调用持有的 client 检查项目并返回详情，交错调用不会覆盖彼此的连接。
- `project-operations-support.ts` 执行 Git 命令、读取分支并补充项目目录是否可用。
- `window-session-bindings.ts` 持有顶层文档、窗口选择和已核实的会话引用。每次核实产生可取消的引用，Browser、Computer、扩展和图片读取用它核对当前身份。
- `session-subscription-service.ts` 打开实际数据来源，使用 SDK 读取快照和事件，把当前订阅上核实的数据交给绑定，并通知仍需要会话状态的消费者。
- `session-update-delivery.ts` 负责旧界面的增量合并、投递、ACK（页面确认收到更新）及重新同步。活动订阅的连接替换由 `activitySubscriptions` 处理。
- `session-operation-input.ts` 校验操作输入；`runtime-selection.ts` 解析桌面默认模型选择。其余读取和转换辅助文件放在本目录对应功能旁。

`chooseProject` 通过系统弹窗选择目录，通过 `readLocalProjectDirectory` 读取本机 Git 分支。打开侧栏已登记的项目也使用本机分支读取入口。新目录在创建 Agent 会话前调用 `inspectProject`，用 daemon 返回的项目 ID 创建会话。

`bootstrap` 通过公开 SDK 读取全局运行默认值。创建会话时，Main 用用户的全局审批设置和项目的默认工作模式，输入框中明确选择的模式优先。单独读取命令时使用公开 SDK。输入框合并读取命令、插件与用量时走同一个内部请求。

## 新增代码和测试

`read-tool-image-preview.ts` 仍只接受后台保存的成功 Read 图片结果；其 Native 历史路径先经 `resolveManagedHistoryPath` 解析并检查真实边界，再执行原图片格式、大小和解码限制。附件卡片使用 assetId，继续走已授权的附件下载流程；不会改写历史正文、工具参数原文或 Shell 命令。

新增会话或项目动作放在 `session-operations.ts` 或其对应职责的辅助文件，服务入口负责获取 client 和转交输入。连接缓存、重建与关闭逻辑保留在连接服务中，不在操作类保存临时 client。

新测试放在 `__test__/`；已有测试可就地补充。`__test__/session-branch-client.test.ts` 暂停 Git 步骤，验证交错的分支调用和迟到连接各自返回所属 client 的项目详情。现有 `session-operations-worktree.test.ts`、`session-service*.test.ts` 和 `daemon-connection-service.lifecycle.test.ts` 覆盖工作目录补偿、输入转交、切换失败恢复和安全关闭。

`session-service.ts` 的 `checkPromptAccepted` 只读取 daemon 的会话输入记录，返回指定输入 ID 是否已被接收；不打开订阅、不创建或重跑任务。renderer 在失败重试前调用对应 IPC，读取失败不能被解释为“未接收”。

会话订阅从公开 SDK 读取消息片段摘要，需要原文时按会话、消息和片段 ID 单独读取。用户引用的插件页面内容由主进程附在同一次输入提交中，由 daemon 校验应用租约和会话归属。

普通提交从桌面待发送记录取得本机交互界面开关的快照，`session-operations.ts` 在开启时随输入提交 `replyPresentation`。重新发送使用原快照，已经入队的请求沿用后台保存的输入。插入当前运行的消息沿用该运行已有的说明。

`sessionHostInfo()` 在启动与刷新时提供已固定的数据根和本机路径信息，文件面板可以独立于 daemon 使用。`renderer-session-access.ts` 为可信主窗口文档申领限权凭据，在窗口、顶层导航或后台连接变化时撤销。默认凭据随 daemon 的项目登记更新。设置 `VYKOR_DESKTOP_SESSION_PROJECTS` 时，凭据始终使用指定的项目 ID。普通列表、搜索和项目分组由页面通过公开 SDK 读取，原 `bootstrap()` 只读取模型和运行配置。

窗口扩展服务与该顶层文档共用普通凭据，通过 `readDesktopExtensions` 读取获准扩展。Main 仍用原连接身份核对库路径和会话绑定。目录流断开会核对本机 daemon 登记是否换代，同一实例上撤销的凭据需要可信窗口重新申领。

daemon 项目入口过滤受管和保留目录。页面继续隐藏渠道目录与 Desktop 历史 `Vykor/YYYY-MM-DD/xN`，并由本机检查登记路径是否可用。

普通会话打开时，页面独立用公开 SDK 读取聊天，并调用 `bindHostSession(sessionId)` 登记宿主选择。这个 IPC 先核对真实窗口、顶层文档和来源，再登记选择并取得该文档的限权凭据。Main 独立读取快照，核对会话 ID 和游标，建立 Browser、Computer、MCP Apps、扩展和工作流所需的绑定。回包只确认绑定，聊天加载、刷新和恢复由页面的 SDK 决定。

`unbindHostSession()` 关闭当前可信窗口的会话绑定。同 ID 重开也取消旧请求。顶层导航开始时撤销旧文档，导航提交后才能建立新引用。撤权、连接替换或断线会取消旧引用。同一文档使用原凭据和客户端重新绑定同一会话时，快照必须达到 Main 自己上次看到的事件位置。断线期间也保留这个位置。新凭据从自己的第一份快照开始核验。

临时会话通过 `openTemporary(sessionId)` 打开。Main 核对该 ID 是否由当前文档创建，以及快照是否为没有父会话的内存会话。Agent 详情或侧聊先登记可取消的辅助订阅。如果当前窗口正在核实主会话，辅助订阅最多等待这次绑定五秒。关闭辅助视图、替换绑定或销毁窗口都会取消等待。随后 Main 根据主会话任务与父子关系核实 Agent 详情，根据内存分支及其来源核实侧聊图片。三者继续使用 Main 的订阅、投递确认及相应图片入口。全局活动保留会话摘要与通知，插件目录使用每窗口限权 SDK 和专用修订流。退役条件和验收见[阶段 4C 实施记录](../../../../../../docs/superpowers/plans/2026-12-01-desktop-daemon-direct-phase-4c.md)。
