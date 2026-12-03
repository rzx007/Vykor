# 普通会话直连 daemon · 阶段 4B 实施记录

阶段 4B 交付已启用且获准的扩展目录、指定资源及专用目录修订。阶段 4A 的窗口绑定继续向 Desktop 提供扩展会话数据，Browser 和 Computer 继续通过各自的私有宿主接口工作。

## 调用链

1. Desktop 扩展请求从可信主窗口顶层文档进入 Main 的扩展 IPC。Main 使用该文档的普通凭据调用公开 SDK。浏览器可用可信 CLI 签发的同类凭据直接调用。宿主连接用于核对实际数据库路径和已有窗口会话绑定；窗口凭据的取消信号限定读目录、资源和订阅的生命周期。
2. daemon 在普通凭据上检查 `readDesktopExtensions: true`、绑定来源、到期时间和撤销状态。目录只返回 `revision`、`contributions` 与公开设置声明 `settingsByPlugin`。资源还须匹配其中的插件 ID、安装范围、包摘要、资源 ID 和目录修订。已提交的安装变动或凭据撤销会使在途读取失效。
3. SDK 经 HTTP 读取内容，以专用 SSE 接收修订。daemon 先订阅已有事件源，再读取安装记录给出当前修订。后续只交付修订和维持连接的心跳。事件写入失败时关闭专用流，恢复从新基线开始。有效凭据的会话范围独立计算。
4. Desktop 的目录连接中断时暂停宿主调用，保留未保存的页面状态，重连先核实新目录。新修订使原请求、工具详情和待确认草稿失效。停用、卸载或撤回显示权释放页面。相同库换连接也释放旧页面；升级和回退继续走已有确认。渲染进程核对通知代次，丢弃 Main 已发出但迟到的旧回包。

## SDK 用法

可信 CLI 可用 `vykor daemon session-access issue --desktop-extensions --origin http://127.0.0.1:4311` 签发。网页仅在内存使用回执中的普通凭据。在连接结束和下一次核实时暂停旧目录下的界面授权。

```ts
import { VykorClient } from "@rzx/client"

const { desktopExtensions } = new VykorClient({ baseUrl, token })
let pending: AbortController | undefined

async function verifyRevision(revision: number, signal: AbortSignal) {
  const catalog = await desktopExtensions.catalog({ signal })
  if (catalog.revision < revision) return
  const entry = catalog.contributions.find(item => item.html)
  if (!entry?.html) return
  const asset = await desktopExtensions.readResource({
    pluginId: entry.pluginId,
    scope: entry.scope,
    expectedPackageDigest: entry.packageDigest,
    resourceId: entry.html.resourceId,
    revision: catalog.revision,
  }, { signal })
  signal.throwIfAborted()
  useApprovedAsset(asset)
}

try {
  for await (const { revision } of desktopExtensions.subscribe({ signal })) {
    pending?.abort()
    pauseExtensions()
    pending = new AbortController()
    const readSignal = AbortSignal.any([signal, pending.signal])
    void verifyRevision(revision, readSignal).catch(error => {
      if (!readSignal.aborted) showReadError(error)
    })
  }
} finally {
  pending?.abort()
  pauseExtensions()
}
```

实际宿主应在新的修订、窗口导航或断线时取消旧读取。收到 401 时交回可信签发方处理；收到 409 时重新核实目录再构造新请求。插件 HTML 继续在隔离文档里运行。

## 退役与保留

删除 Desktop 的管理读取封装 `DesktopPluginResource.desktopCatalog/desktopResource`、`desktopPluginService.desktopResources` 及全局活动钩子 `onDesktopCatalog`。保留安装、授权、卸载和市场管理；本机选目录、浏览与预览继续离线可用。

保留全局活动订阅，直到另有会话摘要、系统和定时任务通知来源。保留 4A 的限权主会话绑定、辅助视图、更新和 ACK，直到扩展、原生操作及辅助视图从替代入口通过窗口隔离、恢复和撤销验证。

## 验收与审核

用真实 Chrome 执行 `node apps/desktop/scripts/session-sidebar-smoke.mjs web-extensions`。夹具从管理入口安装并停用插件，通过 CLI 签发来源绑定的凭据。页面使用公开 SDK 读取确切的 UTF-8 资源字节、收到修订 2、确认旧资源返回 409。

HTTP 回归经过真实路由和安装服务，覆盖范围限制、安装范围与摘要校验、首次订阅竞态、在途撤销、安装变更和到期。并发测试用可控延迟暂停回包，另模拟事件数据库写入失败。Desktop 测试通过连接和文档替身验证通知断开、换代、旧结果、暂停期间的事件补发和窗口隔离。

真实 Electron 的安装、重启恢复、会话扩展和工作台四段通过。工作台夹具核对目录、资源和通知请求都带窗口来源及普通凭据，保留包升级和回退确认。夹具替换系统文件选择器，模拟目录故障和资源延迟，安装、权限确认、网络读取和隔离页面走应用的真实入口。Browser 和 Computer 验证走自动化桥接测试，实际系统键鼠、安装包手工验收和 macOS、Linux 未运行。

Desktop 全量复跑通过 4400 项，测试设置跳过 3 项。服务端全量首跑通过 2638 项并发现 4 个旧测试失败，修正历史备份夹具和原有事件范围断言后，相关 8 个测试文件的 107 项全部通过。服务端全量只运行首轮。SDK、CLI、协议和领域契约测试，以及受影响包的类型检查、公开 SDK 和浏览器打包检查均已通过。

`pnpm check:retired-ui` 和 `pnpm check-docs` 均通过。

独立审核检查了普通权限、异步回包、目录通知、断流恢复和复杂度。修复并复查了暂停期间遗漏的会话通知、事件写入失败时专用流的退出、外部 daemon 换代后已有活动和会话消费者的恢复，以及 renderer 丢弃迟到 IPC 回包。目录推送和手动重读复用同一个渲染进程入口，在更新界面前使旧消息端口请求失效。
