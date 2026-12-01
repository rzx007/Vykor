# 主窗口桌面扩展

主路由挂载 [DesktopExtensionsProvider](provider.tsx)。首次打开和手动重试时，界面向主进程请求目录。之后主进程在变更通知里直接发送已核实的目录、偏好和需要重载的页面标识。界面据此更新入口，保留等待用户确认重载的草稿。浮窗和订阅留在路由外层，独立宠物窗口沿用自己的入口。

- [context.ts](context.ts) 按来源、插件和贡献 ID 查找可用条目，向起始页、侧栏与个性化设置提供选择和打开入口。
- [provider.tsx](provider.tsx) 将侧栏点击和 SDK 的工作台打开请求交给主区域路由。SDK 打开时还要核对 Main 批准时的连接代次，已断开的连接无法触发跳转。
- [frame.tsx](frame.tsx) 依次挂载和释放同一项的沙箱文档。Main 返回一次性地址后，宿主创建 iframe。升级时保留已打开的文档。如果升级后授权减少，宿主会关闭旧文档，包括已隐藏的会话页。用户可在对应的会话页按当前授权重新打开。
- [reload-dialog.tsx](reload-dialog.tsx) 在工作台和浮窗重新加载前提醒用户保存输入，取消时保留原页面。
- [port.ts](port.ts) 检查实际子窗口、沙箱来源和一次性握手，通过独立消息端口处理请求。它收到目录变化或断线即取消待确认草稿，并丢弃 Main 的旧回包。宿主收起浮窗时暂停推送。
- [floating-layer.tsx](floating-layer.tsx) 保存当前打开的浮窗。标题栏支持拖动或方向键移动、缩放。移动结束后由 Main 保存矩形，重启时只恢复已允许恢复且仍打开的浮窗。
- [image.tsx](image.tsx) 显示 Main 核验过的图片与静态首帧，读取失败时显示调用方提供的备用内容。
- [session-views.tsx](session-views.tsx) 把当前会话页上报给 Main，按会话保留已打开的标签和面板。页面留在主窗口根部，标签和右栏为它提供显示区域。切走会话会隐藏页面并关闭数据访问。
- [session-entries.tsx](session-entries.tsx) 从已安装的声明生成会话标签和操作按钮。宿主核对按钮目标后打开视图。
- [session-actions.tsx](session-actions.tsx) 在宿主中定位原消息或预览待追加文字。确认时重新向 Main 核对授权，并从当前可写输入框的草稿末尾追加。

消息边界及窗口恢复测试放在 [__test__](__test__/README.md)。新界面的渲染逻辑放入对应页面，跨页面的文档生命周期留在这里。
