# 服务端与客户端贯通测试

这里通过真实 HTTP 路由、客户端、应用与临时 SQLite 检查共同契约。旧测试入口在本目录，新增测试放 `__test__/`；`vitest.config.ts` 由根配置派生，`tsconfig.json` 检查两处测试。

`__test__/data-root-discovery.test.ts` 使用离线模型、真实 CLI 验证子进程和 Node SDK，验证连续两次迁移、默认发现、正式会话继续、历史文件访问以及临时正文不落库。共用的临时目录/应用帮助代码放在 `../helpers/data-root-fixture.ts`，每例负责关闭自己创建的后台和文件。

运行 `pnpm test:server-client`；根 `pnpm test` 已包含它。测试不访问真实用户数据或付费模型。其它关键契约见[测试索引](../../docs/contract-test-index.md)。

- [会话事件恢复](./__test__/event-recovery.test.ts) 验证限权会话在开流前后、连续积压和快照刷新期间仍能复用原连接，正文完整且不重复，已保存的业务事件按序到达。
- [运行中补充](./__test__/running-follow-up.test.ts) 经过本机 HTTP、公开 SDK、第一方 Run 和脚本化模型，检查接纳与应用、队列提升、过期目标以及停止。
- [公开 Agent 流程](./__test__/public-agent-lifecycle.test.ts) 用两个公开 SDK 客户端检查断线接手、提交幂等、工具审批、`AskUser` 回答、终态消息及按 Run ID 中断。
- [普通会话归属](./__test__/ordinary-session-ownership.test.ts) 检查项目外分支的读取与原 ID 核对，以及桌面文档销毁、清理重试和派发前取消。
- [旧会话插件刷新](./__test__/marketplace-session-refresh.test.ts) 在同一会话验证两次市场安装、后台工作流和任务快照、原页面恢复及待确认操作重试。覆盖同 ID 更新停机失败后刷新模型再重试、写盘失败后恢复、回执重放和卸载后恢复自动选择。
