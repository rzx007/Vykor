# 终端工具

终端展示、会话输入、偏好、主题和链接处理。

## 放置边界

`terminal-access.ts` 用可信窗口的 SDK 直读写 daemon 终端，终端窗口、会话摘要和工具消息共享当前窗口的事件连接。流重新建立后，界面补读原终端的状态和输出。启动时使用 Main 提供本机 Shell 偏好和系统保护的环境设置。

组件、模型、类型和 hook 按本功能共同维护。测试、测试辅助文件和基准测试统一放在同级 `__test__`，沿用被测功能的文件名。

## 主要文件

- [terminal-tool.tsx](terminal-tool.tsx)
- [terminal-access.ts](terminal-access.ts)
- [terminal-context-menu.tsx](terminal-context-menu.tsx)
- [terminal-preferences.ts](terminal-preferences.ts)

## 维护约定

新增独立子功能时同步补充 README 和父级导航。移动文件时更新导入、动态导入与测试 mock，不保留旧路径转发文件。完整规则见 [Desktop 协作约定](../../AGENTS.md)。
