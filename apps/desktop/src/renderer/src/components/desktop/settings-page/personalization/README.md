# 个性化设置

「全局指令」编辑当前后台配置目录的 `AGENTS.md`，支持从旧 `SOUL.md` 保存和查看旧工作台指令。「记忆」里可编辑个人记忆、切换项目查看所属规则与条目，并管理整理偏好。

## 放置边界

个性化设置及管理操作放在这里；会话内的记忆展示不要混入设置页面。

组件、模型、类型和 hook 按本功能共同维护。测试、测试辅助文件和基准测试统一放在同级 `__test__`，沿用被测功能的文件名。

## 主要文件

- [personalization-settings.tsx](personalization-settings.tsx) 提供两个设置页入口。
- [personal-text-editor.tsx](personal-text-editor.tsx) 用连接信号和读取版本绑定草稿。冲突时保留草稿，重新读取后可与当前内容比对。
- [personalization-memory-management.tsx](personalization-memory-management.tsx)

## 维护约定

新增独立子功能时同步补充 README 和父级导航。移动文件时更新导入、动态导入与测试 mock，不保留旧路径转发文件。完整规则见 [Desktop 协作约定](../../AGENTS.md)。
