# 诊断设置

进入诊断页后，工作台用当前会话连接读取 daemon 的就绪状态、日志、实际执行环境和活动任务。换库或离开页面会取消该轮检查。授权已过期的旧结果不会回填，项目限定窗口无法读取全库日志。

## 放置边界

daemon 收集并脱敏结构化日志，诊断页负责展示和生成导出内容。桌面宿主报告应用版本和系统常驻状态，选择导出路径并保存文件，按原窗口连接执行安全重启。

组件、模型、类型和 hook 按本功能共同维护。测试、测试辅助文件和基准测试统一放在同级 `__test__`，沿用被测功能的文件名。

## 主要文件

- [diagnostics-settings.tsx](diagnostics-settings.tsx)
- [diagnostics-log-viewer.tsx](diagnostics-log-viewer.tsx)
- [diagnostics-presentation.ts](diagnostics-presentation.ts)
- [diagnostics-report.ts](diagnostics-report.ts)

## 维护约定

新增独立子功能时同步补充 README 和父级导航。移动文件时更新导入、动态导入与测试 mock，不保留旧路径转发文件。完整规则见 [Desktop 协作约定](../../AGENTS.md)。
