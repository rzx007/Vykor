# 桌面会话入口

本目录负责后台发现、可信窗口授权和本机工作区操作。普通会话的聊天快照、消息片段、事件、配置和写入由界面通过公开 SDK 直接请求 daemon。

## 连接和窗口绑定

- `daemon-connection-service.ts` 查找或启动 daemon，校验协议和数据目录。重启或切换数据目录后重新核对连接，通知当前消费者结束旧请求。
- `renderer-session-access.ts` 为核实过的顶层文档申领限权凭据。文档自身有独立标识，同文档续签仍能找回自己创建的内存会话。导航、销毁和连接失效会撤销原凭据。设置 `VYKOR_DESKTOP_SESSION_PROJECTS` 时，凭据只包括指定项目。
- 界面切换会话时请求 `bindHostSession`，Main 从对应限权连接独立核对会话和事件位置。每个窗口的主绑定由 `window-session-bindings.ts` 保存。`unbindHostSession`、同 ID 重开、断线、撤权及换库会撤销原引用。原凭据下依次看 A、B、A 时，Main 仍用自己在 A 核实过的游标作为下界。
- Agent 正文使用界面自己的会话观察。具名 `bindHostAgent` 为 Browser 和 MCP Apps 建立可取消的宿主引用。先固定发起时的主绑定，如果主绑定仍在读取，最多等待五秒。关闭、替换、切换或销毁会取消该次等待。Main 使用 daemon 核实过的 Agent 状态流，拿到会话 ID 和状态后，再核对自己已经读取的父会话任务。MCP Apps 使用这些字段暂停或关闭相应页面。
- `session-subscription-service.ts` 向应用内的消费者交付主会话 ID、状态、Run ID 和 Run 状态以及同步状态。Computer 用当前 Run 核对预览和中断，Browser 使用 Main 核实过的窗口、会话及原生批准引用。旧会话更新、消费确认和重新同步 IPC 已退役。

## 本机和管理入口

`chooseProject` 通过系统弹窗选择目录，`readLocalProjectDirectory` 读取本机 Git 分支，这些操作可在后台离线时使用。新增目录由页面用 `inspectProject` 获取 daemon 的项目 ID，再通过限权 SDK 创建会话。设置和后台维护使用各自的具名管理入口。

`read-tool-image-preview.ts` 只预览 daemon 确认的成功 Read 结果。Main 先核对当前宿主绑定和该片段的会话归属，再从受管历史路径读取图像并验证格式和大小。生成图的原始内容随界面的 SDK 读取范围失效。桌面附件使用独立的上传草稿或会话资产授权。

## 文件和测试

会话和 Git 的宿主操作留在 `session-operations.ts` 或现有对应辅助文件。项目登记与 daemon 管理传输分别在 `project-resource.ts` 和 `daemon-maintenance-resource.ts`。跨窗口状态由绑定模块负责，请求内的取消信号随具体业务入口传递。

新测试放在 `__test__/`。`agent-host-binding.test.ts` 覆盖辅助绑定等待时的切换、关闭和销毁，也检查 A→B→A 的低快照拒绝。`session-subscription-service.opening.test.ts` 覆盖主绑定刷新、窗口隔离和断线恢复。
