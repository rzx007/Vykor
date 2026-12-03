# 公开 SDK 浏览器夹具

`main.ts` 让普通浏览器通过公开 SDK 访问文件和获准扩展，Vite 从 `index.html` 打包。运行 `pnpm test:client-browser` 检查浏览器打包。运行 `node apps/desktop/scripts/session-sidebar-smoke.mjs web-extensions` 启动临时 daemon 和 Chrome。夹具使用可信管理连接安装并停用扩展，通过 CLI 签发绑网页来源的普通凭据，只把普通凭据交给页面。浏览器读取资源、等待修订并核对旧资源请求返回 409。可用 `VYKOR_SMOKE_CHROME` 指定 Chrome 可执行文件。
