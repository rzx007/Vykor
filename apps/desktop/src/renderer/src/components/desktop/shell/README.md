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

`web-session-shell.tsx` 为普通浏览器提供内存授权、会话分组、搜索和聊天。选中后通过 SDK 读取会话视图，复用 Desktop 聊天记录和生成图片组件。图片原文、文件、普通创建和文本发送使用同一限权连接。切换、重开、断线和撤权会取消旧视图上的图片读取。Web 草稿与原请求保存在浏览器本地存储，凭据只保存在连接内存中。插件与原生能力由具体宿主提供。

`web-prompt-composer.tsx` 和 `web-session-creation.tsx` 在分配新 ID 前，通过浏览器 Web Locks 协调同来源页面的恢复记录，重读已有请求并优先核对原 ID。锁只覆盖本机记录的读取和保存，网络请求交给共用提交函数与 daemon 的同 ID 受理规则处理。新提交需要支持 Web Locks 的现代浏览器及安全上下文（HTTPS 或 localhost）；不具备时仍可核对已有请求。Shell 持有导航版本，迟到的创建结果可以更新列表，不能抢走用户后来选择的会话。

首次读取失败后可点击“刷新列表”重试：列表刷新成功会更新 Shell 内的读取版本，取消旧会话观察并重新读取当前选中的会话，清除旧错误；地址和凭据相同仍复用原 SDK 连接。流已经建立后的断线恢复继续由 SDK 负责。对应回归放在 `__test__/web-session-shell.test.tsx`。
