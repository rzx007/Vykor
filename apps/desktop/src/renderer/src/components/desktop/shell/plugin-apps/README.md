# MCP Apps 常驻页面

此目录拥有窗口级页面生命周期。`provider.tsx` 在根路由挂载，`page-manager.ts` 保存原会话与页面，`frame.tsx` 的 iframe 始终留在这个根节点。会话标签和工具面板复用 `panel.tsx`，只测量位置并改变 CSS。

应用按插件插槽显示在会话标签或右侧工具面板。点击菜单或聊天中的具名入口，都定位到宿主核实的同一页面。查看已有页面时保留草稿和最新正文。实时结果更新原页面，由右上角工作摘要提示新应用。Excalidraw 的实时 `create_diagram` 成功结果会为当前会话的常驻页面自动定位一次。会话切换、手动收起或显式选择其他应用会取消待展开请求。权限确认期间照常投递结果，等原请求继续后才核实是否仍可自动定位。页面支持的显示模式受区域边界约束。收起面板、切换应用或会话时，iframe 留在根节点，SDK 收到零宽和零高的 `containerDimensions`，页面可据此暂停初始化读取。

`transport.ts` 使用 ext-apps 1.1.2 的官方 `AppBridge(null, ...)` 和 `PostMessageTransport(peer, peer)`，一个 iframe 一套协议。`handlers.ts` 将官方工具、资源请求转到有限 preload；真实 MCP Client、lease 和执行函数留在 Main。`controller.ts` 先取得 Main 固定的请求，再显示宿主确认，等待原回执终态后返回完整 MCP result。主题和字体变化只更新 host context，其中正文和代码字体分别来自根元素的 `--font-sans`、`--font-mono`。

`queueInitial` 按源 Part 保存初始/模型工具结果，初始化后每个不同的成功 Part 发送一次；重复 Part 不再次通知。页面主动工具调用直接响应其 promise，不发送第二份 tool-result。官方 message/model-context/widgetState handler 继续固定原会话和后台；不能给页面增加自定义协议、自由选会话或执行函数。

同一条助手回复中的成功工具结果，只有目录能唯一确定同一应用入口时才合并为一个具名按钮，按钮打开最新成功结果。会话、插件版本或摘要、后台及资源不同的结果不合并；多个入口共用资源时保留各自按钮。合并仅影响展示，原始工具记录、权限检查和操作回执保持完整。

目录查询只负责减少重复，不阻塞打开入口；查询期间保留原入口，各组独立完成归并。切换会话或来源后，旧查询结果不能回写当前显示。

窗口最多保留 8 个页面，同会话最多 4 个；超限拒绝新开。隐藏、切会话或切工具不释放草稿。显式关闭先暂停 Main 准入和确认，固定版本 durable close 成功后再取消原操作、查询回执并有界 teardown；版本冲突保留同 frame/草稿，等待明确重试；关闭某个窗口的 mount 不等同于关闭共享 durable app。断线保留 iframe，仅禁用操作；恢复查询原操作，不重新 invoke。unknown 由服务端持久事实控制，页面显示待核实并拒绝新工具/message。

测试放在 `__test__`；真实 Electron 入口为 `apps/desktop/tests/plugin-apps-electron/plugin-app-check.ts`，使用生产 Provider、Main IPC、官方 App 和独立真实后台。样式由用户查看，不包含截图或视觉预览。

旧 Native UI 已退役，历史记录只显示文字与停用提示；所有活页面由 `shell/plugin-apps` 使用官方 AppBridge 承载。
