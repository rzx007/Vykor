# 插件视图浏览器入口

[index.ts](./index.ts) 导出 `connectDesktopHost()` 和视图使用的数据类型。连接后，SDK 用消息端口发送请求，按请求 ID 接收结果，并向订阅者交付上下文、区域和会话变化。

SDK 在页面内保存待处理的请求和订阅。插件权限、当前会话和持久状态由宿主管理。页面退出时连接断开，待处理请求随之结束。新增页面端方法和类型放在本文件，宿主实现与验证见[桌面扩展宿主](../../../apps/desktop/src/main/features/desktop-extensions/README.md)。
