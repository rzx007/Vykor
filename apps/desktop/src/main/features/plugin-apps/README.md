# Desktop MCP Apps Main 宿主

`plugin-app-service.ts` 保存窗口归属、原会话与经过服务端验证的应用来源、租约和工具目录。renderer 只得到挂载 ID、一次性文档 URL 和去掉租约的状态。目录查询与首次挂载从 [Main 会话绑定](../session/window-session-bindings.ts)取得原引用，异步步骤完成后复验。已挂载应用固定原会话，应用准备和执行继续由 daemon 核验自身租约和授权。

`plugin-app-client.ts` 为每个已认证连接保留同一个宿主请求对象，用来复核活动窗口的连接身份。`plugin-app-resource.ts` 请求后台的应用状态、资源和操作回执；`plugin-app-policy.ts` 在读取后校验后台保存的策略。会话读取继续使用公开 SDK。新增宿主后台请求放在本目录，新测试放在 `__test__/`。

[isolated-documents.ts](./isolated-documents.ts) 为两个隔离文档协议验证摘要、记录真实子 frame 并共享每窗口八页预算。`document-store.ts` 对 MCP Apps 附加会话归属及每会话四页限制；`resources.ts` 检查官方资源结构、URI、MIME、base64 和解码大小。`document-security.ts` 是整个 Electron session 唯一 onBeforeRequest owner，旧、新 scheme 显式注册，避免互相覆盖安全策略。原 window-policy 接受两个 store 的结构接口，保留导航、下载与退役 frame 限制。

`ipc.ts` 只接收已注册窗口的 mainFrame 调用。请求参数不能指定后台、lease、运行函数。工具参数在确认前独立有限 JSON 复制，Main 产生 requestId 并固定 controlRevision。invoke 丢失回应后只查原 receipt。`release` 只撤窗口 mount；只有 `close` 才用固定 expectedRevision 关闭 durable app。关闭时先暂停新准入/待确认，成功后再取消旧工作并销毁 frame；版本冲突保留草稿和原 frame，刷新回执但不自动换版本重放关闭。

普通聊天提交前，Main 向 daemon 登记本次 App 上下文捕获。页面只收到捕获 ID。daemon 受理消息前核对原凭据、输入 ID、捕获内容和 App 租约。明确释放挂载或替换选区时，Main 先停止本机使用，再等待 daemon 确认撤销原捕获。撤销回包丢失时保留待核对状态，重试沿用原捕获 ID。主会话切换与凭据失效同样启动撤销。会话已经离开当前授权范围时，daemon 仍能按原捕获身份取消。

后续消息功能可通过 `getBinding(ownerId, mountId)` 和 `assertBinding(binding)` 取得并复验同一个 Main 绑定；必须继续限制原会话和当前 canMessage/lease，并在确认前复制有限 JSON。
