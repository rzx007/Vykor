# 应用事件出口

把已保存的事件重放和后续通知提供给 HTTP、渠道及嵌入调用方。

## 入口与流程

`ApplicationEventService.subscribe()` 先注册订阅，再取得当前游标。事务提交后，`broadcastSince` 只通知可读位置，消费者调用 `next()` 时才从存储按序读取，每次最多 128 条。持久事件积压时继续分页，发布方不扫描历史，也无需为每个落后的客户端保留完整队列。

`broadcastEvent(event, "transient")` 接收不写入历史的正文、推理和工具生成进度。旧接口未声明来源时会额外查一次该序号，已保存的记录也走分页补读。

每个会话最多缓存 1024 条临时增量或 1 MiB，所有会话合计最多 4096 条或 8 MiB，任一上限触发淘汰。字节按序列化后的 UTF-8 估算，对象和索引另占内存。窗口按全局序号与持久页合并，满页时只交付到该页最后一条。过滤、预留序号和临时事件都会产生正常的序号跳跃。

`subscribeState` 仅用于可整体恢复的单会话视图。快照与开流之间的临时增量也可补读。缺失本会话的增量、清理了未读历史或游标早于本服务启动时，迭代器发出 `resync_required`，客户端取得覆盖指定位置的快照后继续消费。服务只记录最近 4096 个会话的缺口，无法确认更早范围时保守刷新。删除会话会清除对应的临时窗口，并使读者丢弃过期的缓存页。

单会话视图读取积压时，同一消息片段、同一字段的连续文字可拼成一帧，合并后最多 64 KiB。同一次运行的连续临时进度只发最新一条。合并不会跨过持久事件或快照游标，也不会改动原始订阅读取的记录。

订阅有积压且连续 60 秒没有读取进展时，服务释放该订阅。新事件到达不会延长等待时间。没有积压的空闲连接不计时。

原始事件订阅不接收恢复通知。未读临时事件淘汰时保留 `ApplicationEventBackpressureError`，未读持久记录被保留策略清理时报告 `ApplicationEventHistoryError`。活动摘要与状态观察只读持久变化，侧栏丢失所关注的历史时沿用已有的提醒补读和基线恢复。首次读取前或等待读取时，通过取消信号或迭代器的 `return()` 都能释放订阅。

历史读取失败时，服务先把原始 Error 放进终止信号，再让当前迭代抛出同一个错误；非 Error 的失败在终止信号中转换为固定的错误，避免被当作正常取消。HTTP 因而返回读取失败，不会把异常当作正常关闭。正常取消和服务关闭仍使用正常终止原因。

## 状态归属

存储持有会话快照、事件事实和序号。订阅分别记录可读上限、已检查的序号以及最后交给传输层的序号。客户端自行保存成功应用的游标。每次读取分别取最多 128 条持久记录和临时记录，合并后只保留前 128 条。暂停的读者至多持有这一页，避免遍历窗口时挂起导致旧数据无法回收。

历史查询与实时广播共用 `matchesSessionEventScope`。管理和原生调用指定会话时接收该会话的事件及没有 `sessionId` 的全局事件，过滤其他会话的私有事件。HTTP 普通凭据传入 `includeGlobal: false`，只接收目标会话事件及包含该目标的 `session.deleted`。删除通知只保留目标 ID。其他全局事件（包括含定时任务回复的事件）在历史分页前排除。

已经授权的 HTTP 订阅可在目标消失后收到自己的删除通知，发送后关闭。若删除前仍有积压，或期间断线，也可能先关闭流，由客户端的新快照请求核实目标不可用；不继续发送已失去权限的旧更新。新请求仍须验证目标存在且在凭据范围内。撤销和到期仍通过原取消信号立即关闭订阅。规则位于 domain-contracts 的会话契约，事件视图由此服务整理，HTTP 只选择已认证调用方的范围。

## 主要文件

| 文件 | 主要接口或用途 |
| --- | --- |
| [application-event-service.ts](./application-event-service.ts) | `ApplicationEventStore`、`ApplicationEventStreamOptions`、`ApplicationEventSubscription`、`ApplicationEventService` |
| [transient-event-window.ts](./transient-event-window.ts) | 按序读取临时增量，管理会话和全局容量，通知淘汰 |
| [index.ts](./index.ts) | 汇总本分类的公开接口 |

## 测试与维护

事件重放、游标推进和订阅释放放在这里；执行事件如何写入会话记录由 agent 与 session/transcript 处理。

在 PowerShell 中用 `$env:VYKOR_EVENT_COUNT=10000` 设置负载，再运行 `pnpm --filter @vykor/server test events-catchup.integration`。测试使用 SQLite 和两个本机 HTTP 连接，暂停一个读端，校验恢复后的每个序号。耗时从事件追加完成计到客户端解析完成。CPU 和常驻内存包含同进程的测试读端，内存按批采样。

在仓库根目录运行 `node --expose-gc --import ./apps/cli/node_modules/tsx/dist/loader.mjs packages/server/src/application/events/__test__/paused-reader.bench.mjs`，可验证暂停期间已淘汰的临时事件能被回收，并查看每批垃圾回收后的进程堆内存。

测试放在本分类同层的 `__test__/`；覆盖多个子分类的测试放在共同上层的 `__test__/`。迁移文件时同步导入、公开入口和文档链接。
