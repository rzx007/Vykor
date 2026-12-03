# 项目知识

[knowledge-resource.ts](./knowledge-resource.ts) 提供 `client.knowledge`。TUI 命令和 Desktop 个性化设置用已有的管理连接调用它，传入 daemon 实际工作目录。

- `listMemory`、`getMemory`、`addMemory`、`updateMemory`、`removeMemory` 和 `clearMemory` 查询和修改项目记忆。daemon 对有版本条件的修改核对当前记忆版本。
- `listFacts` 和 `replaceFact` 查询和替换项目环境事实。daemon 保存替换记录，并返回与旧值相关的条目。
- `getContextPreview`、`getContextStatus` 和 `getContextUsage` 读取项目上下文报告。 `startDream` 启动记忆整理并返回后台任务 ID，使用 `client.jobs` 观察运行。

项目记忆、事实和上下文由 daemon 读取和保存。SDK 送出请求并返回 daemon 的结果。新增项目知识方法放本目录，测试放在 [__test__/](./__test__/knowledge-resource.test.ts)。
