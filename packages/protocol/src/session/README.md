# 会话数据

定义会话快照、输入、模型配置、目标及会话请求。

## 主要文件

| 文件 | 主要导出 |
| --- | --- |
| [session-goals.ts](./session-goals.ts) | `parseCreateSessionGoalInput`、`parseUpdateSessionGoalInput`、`parseGoalActionInput` |
| [session-input-items.ts](./session-input-items.ts) | 统一导出本分类的类型与函数 |
| [session-model.ts](./session-model.ts) | 统一导出本分类的类型与函数 |
| [session-requests.ts](./session-requests.ts) | `CreateSessionInput`、`ForkSessionInput`、`UpdateSessionInput` |
| [session.ts](./session.ts) | `AgentSessionStateSnapshot`、`SessionStateSnapshot` |

## 入口与处理步骤

主要入口或定义见 [session-goals.ts](./session-goals.ts)。

请求进入会话服务后，服务端按这些字段构造快照和事件；客户端引用相同定义完成解析和展示。

`AgentSessionStateSnapshot` 包含会话生命周期数据和可选的库标识 `libraryID`，公开 SDK 将它导出为 `SessionStateSnapshot`。恢复时核对库标识、目标会话和快照游标。旧版后台可以省略库标识。服务端和内部应用使用扩展后的 `SessionStateSnapshot`，保留插件应用附加数据。

## 状态放在哪里

这里只定义和校验传输数据；业务数据由 Services 保存，客户端展示状态由 Client 保存。

## 新代码与测试

与本目录职责一起修改的代码放在这里；跨分类的公共入口由上层目录组织。

测试位于 [`__test__/`](./__test__)；只覆盖下级分类的测试放在对应分类的 `__test__/`。

`session-access.ts` 定义普通凭据、项目范围、具名写操作、读写能力、创建和输入回执。可信签发方可以用 `allRegisteredProjects: true` 跟随项目登记，或用 `projectIds` 固定范围。普通写操作逐项授予。受管项目外创建由 `allowManagedOutsideProject` 明确授权。

可信签发方可另授 `readDesktopExtensions: true`，让该凭据读取获准扩展目录、指定修订的资源和目录修订流。这个字段独立于会话项目范围。

可信桌面宿主用实例 token 登记当前窗口文档。`DESKTOP_DOCUMENT_HEADER` 标记 Main 已核实的窗口连接，daemon 按登记的来源、项目范围和具名操作授权。文档连接关闭后，原窗口标识立即失效。

`isOrdinarySessionReadTarget` 统一识别顶层持久会话和用户创建的持久分支。分支的 `fork.sourceSessionId` 必须与 `parentId` 一致，带子 Agent 标记或临时存储的会话仍不属于普通读取目标。这个函数只识别目标类型，项目授权由 daemon 核对，页面不能据此授予权限。

`session-activity.ts` 定义限权活动的基线和变化。摘要包括侧栏记录、执行状态和必要的运行或审批标识。 `activity-projection.ts` 以最近运行、目标及待处理审批为依据确定摘要状态，不读取正文。
