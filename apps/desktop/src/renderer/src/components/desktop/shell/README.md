# 桌面全局行为

会话事件桥接、全局快捷键和通知宿主。

## 放置边界

放置贯穿桌面生命周期的事件接入；页面自己的交互放回页面分类。

组件、模型、类型和 hook 按本功能共同维护。测试、测试辅助文件和基准测试统一放在同级 `__test__`，沿用被测功能的文件名。

## 主要文件

- [desktop-session-event-bridge.tsx](desktop-session-event-bridge.tsx)
- [use-desktop-shortcuts.ts](use-desktop-shortcuts.ts)
- [desktop-toast-host.tsx](desktop-toast-host.tsx)

## 维护约定

新增独立子功能时同步补充 README 和父级导航。移动文件时更新导入、动态导入与测试 mock，不保留旧路径转发文件。完整规则见 [Desktop 协作约定](../AGENTS.md)。

- [plugin-apps](plugin-apps/README.md)：根节点拥有 MCP Apps 常驻 iframe，侧栏只提供位置；Main 保留原会话、后台和操作权限。
- [desktop-extensions](desktop-extensions/README.md) 管理主窗口插件浮窗、起始页隔离文档与浏览器 SDK 的消息端口。

`web-session-shell.tsx` 为普通浏览器提供内存授权、会话分组、搜索和只读聊天。选中后通过 SDK 读取会话视图，复用 Desktop 聊天记录组件。文件使用同一限权连接按需读取。Web 入口跳过桌面草稿与插件宿主。

首次读取失败后可点击“刷新列表”重试：列表刷新成功会更新 Shell 内的读取版本，取消旧会话观察并重新读取当前选中的会话，清除旧错误；地址和凭据相同仍复用原 SDK 连接。流已经建立后的断线恢复继续由 SDK 负责。对应回归放在 `__test__/web-session-shell.test.tsx`。
