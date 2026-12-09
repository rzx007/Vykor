# 公开静态资源

`favicon.png` 复用 Vykor 应用的 32×32 图标。Astro 在构建时原样复制这里的静态资源，并从产物移除本 README。

`agent-openapi.json` 由 [Agent HTTP API](../src/content/docs/reference/agent-http.mdx) 提供下载，对应公开 SDK 资源的 HTTP 操作。

资源由页面通过部署前缀引用，没有运行时状态。新增公开资源放此目录，内容与主题代码放 src。
