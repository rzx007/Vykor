# 计划任务页面

计划任务列表、详情、编辑和动作菜单。

## 放置边界

定时页通过可信 Desktop 窗口已有的限权连接，在 renderer 用 `@rzx/client` 直接读取和写入任务及运行。daemon 保存任务和运行状态，侧栏通过 SDK 直接订阅定时活动。

`manual-runs.ts` 按库和任务保存立即运行的待核对记录。`task-creation.ts` 按库保存新建任务的原请求标识和参数。记录保存在当前窗口，离开页面或同库重连后仍可核对。只有 daemon 明确未受理时才提供重试，重试前会再次查询同一请求。

组件、模型、类型和 hook 按本功能共同维护。测试、测试辅助文件和基准测试统一放在同级 `__test__`，沿用被测功能的文件名。

## 主要文件

- [scheduled-page.tsx](scheduled-page.tsx)
- [scheduled-detail.tsx](scheduled-detail.tsx)
- [scheduled-task-editor.tsx](scheduled-task-editor.tsx)
- [task-creation.ts](task-creation.ts)

## 维护约定

新增独立子功能时同步补充 README 和父级导航。移动文件时更新导入、动态导入与测试 mock，不保留旧路径转发文件。完整规则见 [Desktop 协作约定](../AGENTS.md)。
