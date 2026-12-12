# 会话事件服务实现计划

**目标**　慢读者可以在原连接上补读已保存的事件。临时输出超出可恢复范围时，支持快照恢复的会话客户端在原连接内校准状态。

**实现**　TypeScript 服务通过 SQLite 的有序查询分批读取，HTTP 保持按需拉取。SDK 只在单会话状态同步时协商恢复，原始事件接口继续逐条交付。断线且没有完整覆盖凭据时仍按原流程刷新快照。

### 1. 事件交付与 HTTP

- [x] 在 `packages/server/src/application/events/__test__/application-event-service.test.ts` 先验证积压 10000 条后 `expect(slow.signal.aborted).toBe(false)` 以及按序补齐、过滤、取消和读失败。用 `pnpm --filter @vykor/server test application-event-service events-backpressure` 复现旧的超限中断。
- [x] 修改同目录上层的 `application-event-service.ts`。提交后只通知可读位置，消费时用 `listEvents({ afterSeq, sessionId, includeGlobal, limit: 128 })` 读取。合并有界临时窗口，逐个订阅判断是否缺失，验证分页边界、选择性清理及删除。
- [x] 在 `packages/server/src/http/routes/events.ts` 接入 `recovery=snapshot-v1`，只向协商的单会话发送不带 id 的 `event: resync_required` 和 `data: {"sessionId":"s","through":42}`。用 `events-backpressure.test.ts` 和现有授权、提醒、观察工具测试覆盖旧客户端及撤销。

### 2. 客户端状态

- [x] 在 `packages/client/src/resources/session/__test__/session-subscription.test.ts` 和 `packages/client/src/state/__test__/sync.test.ts` 模拟控制帧、快照滞后、取消和已覆盖增量，先运行 `pnpm --filter @rzx/client test session-subscription sync.test` 验证旧实现失败。
- [x] 修改 `packages/client/src/resources/session/event-resource.ts`、`session-read-resource.ts`、`packages/client/src/state/sync.ts`。只在状态同步时启用控制帧，校验快照会话和 `snapshot.cursor >= through`，成功后在同一流继续消费。复跑客户端测试并检查类型。

### 3. 真实连接验收

- [x] 在 `packages/server/src/http/__test__/` 建立本地 SQLite 和 TCP 负载测试。暂停一个读者，并行验证另一个读者的事件序号，恢复后保证两端完整有序，输出延迟分位数、读页及进程内存数据。
- [x] 运行服务与客户端回归、类型检查、`pnpm check:retired-ui`、`pnpm check-docs` 和 `git diff --check`。复核快照与原始事件边界、授权及取消语义，记录实测范围。

## 本地验收记录

Windows、Node 24.10.0、临时 SQLite 数据库和两个本机 TCP 读端。每个事件约 4 KiB，每批 64 条，等待快端读完后才写下一批。旧版 `279252986` 在 3072 条用例中断开慢端。新实现通过同一用例，另外用 `VYKOR_EVENT_COUNT=10000` 验证了更长的积压。

| 10000 条单次实测 | 暂停慢端期间 | 恢复读取后 |
| --- | --- | --- |
| 墙钟耗时 | 3190 ms | 756 ms |
| 进程 CPU 用时 | 3015 ms | 1063 ms |
| 历史读取调用和行数 | 159 次，10128 行 | 78 次，9872 行 |
| 进程常驻内存 | 初始 202 MiB，按批采样最高 279 MiB | 结束时 287 MiB |

快端从写入完成到解析的延迟 p95 为 24.27 ms，p99 为 32.34 ms。慢端含人为暂停的 p95 为 3042.45 ms，p99 为 3159.26 ms。两个读端均在原连接上按序收齐，随后都收到新增的一条。进程数据包含 SQLite、HTTP、测试框架和两个读端，不能直接换算单个订阅的成本或线上时延。

另用真实 SDK 与限权 HTTP 路由验证了两批各 1200 条临时增量，第二批在恢复快照请求期间到达。只打开一条流，初始快照后补取一次快照，尾部文字继续按序追加。

用[暂停读者测试](../../../packages/server/src/application/events/__test__/paused-reader.bench.mjs)单独检查临时事件的内存回收。先填满 1024 条窗口，读一条后暂停，再发布一条观察用事件和三批各 60000 条增量。每批后主动触发垃圾回收。原先跨暂停保留 Map 迭代器时，Node 进程堆内存从 7.61 MiB 增至 61.00 MiB，观察用事件仍被引用。改为交付前取出有界的一页后，堆内存从 7.62 MiB 增至 7.79 MiB，观察用事件已回收。该测试只测应用事件服务和测试代码，未启动数据库或 HTTP。
