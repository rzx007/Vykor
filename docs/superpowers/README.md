# 方案、实施计划与验收记录

> 状态：当前过程资料目录入口；各文件按其阶段和证据阅读。

| 目录 | 内容 | 怎样使用 |
| --- | --- | --- |
| `specs/` | 需求、设计和验收标准 | 确认是否待评审、已批准或被替代，不等同于实现 |
| [plans/](./plans/README.md) | 实施步骤、文件清单和阶段检查 | 用于追踪过程，完成状态仍需代码及验收证据 |
| `reviews/` | 一次评审或验证的发现和结果 | 只适用于所检查版本及范围，不保证后续实现未变 |

文件名日期帮助定位，不能单独证明新文件已经实施。旧方案与当前代码冲突时，按[文档维护约定](../documentation-policy.md)核实；确定已经替代的方案保留历史，当前规则写回主题手册。

当前入口和已知待评审提案见[文档目录](../README.md)。新增过程记录沿用对应子目录，不把长期操作手册放在实施计划中。

## 待实施任务

- [Agent Core 职责与入口收敛](./plans/2026-12-05-agent-core-responsibility-convergence.md)按运行路径、公开入口、装配与循环策略分阶段验收。
- [Agent 浏览器操作与可重跑流程](./plans/2026-11-17-browser-agent-and-replay.md)复用桌面浏览器和权限，实现从项目聊天走通、保存和重跑，并归档每次结果。
- [运行中补充设计说明](./specs/2026-11-10-running-follow-up-design.md)与[六项实施计划](./plans/2026-11-10-running-follow-up.md)：按 Ponytail 审核删去重复状态、强制协议升级和偏好持久化；保留三个前置修复、两入口接线及全部 17 项验收场景，实施和验证结果见[验收记录](./reviews/2026-11-16-running-follow-up.md)。

## 已验收的实施记录

- [桌面 UI 扩展第三批](./plans/2026-11-30-desktop-ui-extensions-batch-3.md#实施与验收记录)记录从真实侧栏打开工作台、返回会话、停用和重载的结果。
- [桌面 UI 扩展第二批](./plans/2026-11-30-desktop-ui-extensions-batch-2.md#实施与验收记录)记录了会话读取授权、草稿预览及真实会话入口。

- [桌面 UI 扩展第一批](./plans/2026-11-30-desktop-ui-extensions-batch-1.md#实施与验收记录)记录起始页造型、全局浮窗、主题和应用内品牌的 Windows 桌面验收。
- [Daemon 公开 Agent 契约与应用客户端退役](./plans/2026-11-19-daemon-public-client-convergence.md)记录六批实施结果、旧包退役和 Windows 覆盖升级验证。
