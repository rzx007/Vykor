# 文档预览页面

此目录提供 Desktop 和 Web 文档预览共用的独立页面。`index.html` 加载 `main.ts`，后者等待父窗口发来的 `document:open` 消息，校验文件名、字节内容和大小后创建预览器。

`main.ts` 持有当前预览器，新文件打开或页面关闭时销毁旧实例；加载完成、错误和就绪状态通过 `document:loaded`、`document:error`、`document:ready` 消息返回父窗口。文件内容不在这里持久保存。

`style.css` 管理预览工具栏和页面外壳，导入随应用提供的 Inter / Noto Sans SC，默认字体与桌面界面一致；PDF、DOCX 等文件内部的字体仍由文档内容决定。父窗口传入的颜色写入 `--preview-*` 变量。

新增格式适配和预览外壳样式放在这里；父窗口的文件选择、授权和消息发送留在原功能模块。新增测试放在 `__test__/`。

`buildDocumentPreview` 把同一份静态页面分别输出到 Desktop 的 `out/document-preview` 或 Web 的 `out/web/document-preview`。Desktop 继续通过本机协议离线加载；Web 使用同源静态入口。父窗口的 iframe 仅允许脚本，不开放同源权限。页面不带 SDK、令牌或宿主桥接，仅接受父窗口传来的字节。Web 预览服务器为这些静态模块和 PDF 资源提供 CORS，并用独立 CSP 只允许预览目录、Blob 与内嵌图片，禁止网络文档、导航和其他 iframe。

Web 默认入口为 `http://127.0.0.1:4311/document-preview/index.html`；部署到其他来源时，在构建和启动时设置相同的 `VYKOR_WEB_ORIGIN`，使主页面只允许这个确切文档入口。父页面的 daemon 连接地址仍由 `VYKOR_WEB_DAEMONS` 控制。

使用其他静态服务器时，需保留 `vite.web.config.ts` 设置的响应头：主页面限定 daemon 地址和文档 iframe 入口，文档目录使用独立 CSP 和允许其沙箱加载静态模块的 CORS 头。只复制构建文件不会自动带上这些服务器响应头。
