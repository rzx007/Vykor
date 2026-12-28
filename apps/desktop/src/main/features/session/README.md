# 桌面会话入口

本目录负责后台发现、可信窗口授权和本机工作区操作。普通会话的聊天快照、消息片段、事件、配置和写入由界面通过公开 SDK 直接请求 daemon。

## 连接和窗口绑定

- `daemon-connection-service.ts` 查找或启动 daemon，校验协议和数据目录。重启或切换数据目录后重新核对连接，通知当前消费者结束旧请求。
- `renderer-session-access.ts` 用 daemon 的实例凭据为可信顶层文档登记连接。响应流随文档存活，关闭后 daemon 释放该文档的临时聊天。界面只收到地址和连接标识。Main 仅向这份文档发往当前本机 daemon 的请求补实例鉴权和文档标识。设置 `VYKOR_DESKTOP_SESSION_PROJECTS` 时，daemon 按指定项目限制该连接。
- 登记流断开或 Main 作废后台连接时，`renderer-session-access.ts` 撤销该窗口的鉴权，并只向该窗口发送失效的连接编号。初次登记临时失败由 IPC 返回可重试错误，界面据此重新登记并读取数据。
- 界面切换会话时请求 `bindHostSession`，Main 从对应限权连接独立核对会话和事件位置。每个窗口的主绑定由 `window-session-bindings.ts` 保存。`unbindHostSession`、同 ID 重开、断线、撤权及换库会撤销原引用。同一连接下依次看 A、B、A 时，Main 仍用自己在 A 核实过的游标作为下界。
- Main 通过当前会话的限权事件流发现删除。断线时旧引用失效，重连只查询当前会话的快照。会话已删除或不可访问时，结束该绑定并撤销图片访问。登记桌面窗口时无需读取删除历史。
- Agent 正文使用界面自己的会话观察。具名 `bindHostAgent` 为 Browser 和 MCP Apps 建立可取消的宿主引用。先固定发起时的主绑定，如果主绑定仍在读取，最多等待五秒。关闭、替换、切换或销毁会取消该次等待。Main 使用 daemon 核实过的 Agent 状态流，拿到会话 ID 和状态后，再核对自己已经读取的父会话任务。MCP Apps 使用这些字段暂停或关闭相应页面。
- `session-subscription-service.ts` 向应用内的消费者交付主会话 ID、状态、Run ID 和 Run 状态以及同步状态。Computer 用当前 Run 核对预览和中断，Browser 使用 Main 核实过的窗口、会话及原生批准引用。旧会话更新、消费确认和重新同步 IPC 已退役。

## 本机和管理入口

`chooseProject` 通过系统弹窗选择目录，`readLocalProjectDirectory` 读取本机 Git 分支，这些操作可在后台离线时使用。新增目录由页面用 SDK 的 `projects.inspect` 获取 daemon 的项目 ID，再用同一个连接创建会话。

普通 Read 工具图片由 renderer 按会话、消息和片段 ID 通过 SDK 请求。daemon 核对原记录并从其保存的来源读取图片。图片随界面的 SDK 读取范围失效。桌面附件使用独立的上传草稿或会话资产授权。

聊天中的一次性工具审批使用当前文档经 SDK 提交，daemon 核对原请求、原 Run 和会话归属。`computer:reply-permission` 仅处理电脑输入的原生审批，Main 复核当前窗口后走 Computer 私有连接。

## 文件和测试

会话宿主操作放在 `session-operations.ts` 或现有辅助文件。界面直接用 `client.projects` 登记项目、查看和修改分支，由 daemon 在项目所在环境核实目录和 Git。Computer 发送需要 Main 核对现场窗口，恢复时由页面通过原会话读取核对输入回执。跨窗口状态由绑定模块负责，请求内的取消信号随具体业务入口传递。

新测试放在 `__test__/`。`agent-host-binding.test.ts` 覆盖辅助绑定等待时的切换、关闭和销毁，也检查 A→B→A 的低快照拒绝。`session-subscription-service.opening.test.ts` 覆盖主绑定刷新、窗口隔离和断线恢复。

[window-session-bindings.ts](./window-session-bindings.ts) 在读取主会话快照并核实 ID 后，单独保留浏览器所需的会话授权。它只在同一窗口文档和后台连接内有效，切换聊天不会中断原网页的操作。撤销、归档、删除、连接失效或窗口重新加载时，原授权失效。其他工具仍检查当前会话。
