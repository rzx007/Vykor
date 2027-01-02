# 插件视图 SDK

`@rzx/plugin-view` 供 OpenHarness 的隔离插件页面连接其宿主窗口。把它随页面脚本一起打包进离线 HTML。应用宿主负责挂载页面，核对插件权限和当前会话。

## 主要文件与调用入口

浏览器入口是 [src/index.ts](./src/index.ts)。页面调用 `connectDesktopHost()` 建立消息通道，再通过 `host.host.describe()` 读取当前视图可用的动作。

```ts
import { connectDesktopHost } from "@rzx/plugin-view"

const host = await connectDesktopHost()
const description = await host.host.describe()
```

## 下载页面生成的文件

在视图的 `permissions` 中声明 `files.download`，在按钮点击时调用已连接的宿主。只有当前可见且获得焦点的页面能请求下载。

```ts
await host.files.download({ filename: "report.csv", blob: new Blob([csv]) })
```

宿主接受请求后会让用户选择保存位置。调用返回时文件可能尚未写入，实际结果见下载中心。

## 处理步骤与状态

宿主向页面注入 `window.vykor.connect()`，SDK 复用这个连接的 `desktop` 接口。直接调用 `connect()` 可取得已授权的 `deps`、消息操作和页面终止信号。连接后，SDK 发送请求、交付订阅事件，并在页面关闭时释放端口。主题、视图存储、会话访问和草稿都由宿主管理，页面保存自己的临时交互状态。调用是否完成由宿主回复。

视图消息接口和页面端类型放在本包。宿主的挂载和授权实现见[桌面扩展宿主](../../apps/desktop/src/main/features/desktop-extensions/README.md)，插件构建和用法见[会话记录示例](../../examples/plugins/session-records/README.md)。
