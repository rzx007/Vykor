# 应用事件出口

把已保存的事件重放和后续通知提供给 HTTP、渠道及嵌入调用方。

## 入口与流程

`ApplicationEventService.subscribe()` 先接入实时通知并记录历史截止序号，消费者开始读取时才每次取最多 128 条历史，重放止于该截止点，之后输出新提交的事件。每条交给消费者后才更新已消费游标；排队进度不作为恢复位置。

每个订阅最多排队 1024 条实时事件，另保留当前一页历史。超限立即清空队列、移除该订阅，并通过订阅的 `signal` 通知传输层；后续迭代抛出 `ApplicationEventBackpressureError`，其中 `lastConsumedCursor` 是实际交付的最后一条序号。其他订阅继续工作。调用方用自己实际应用成功的游标重连；会话临时正文仍由已有快照恢复。取消信号在迭代尚未开始时也会释放订阅。

历史读取失败时，服务先把原始 Error 放进终止信号，再让当前迭代抛出同一个错误；非 Error 的失败在终止信号中转换为固定的错误，避免被当作正常取消。HTTP 因而返回读取失败，不会把异常当作正常关闭。正常取消和服务关闭仍使用正常终止原因。

## 状态归属

事件事实与序号保存在存储中，订阅者和待发送队列保存在服务实例内。

历史查询与实时广播共用 `matchesSessionEventScope`。管理和原生调用保持原有语义：指定会话时接收该会话的事件及没有 `sessionId` 的全局事件，过滤其他会话的私有事件。HTTP 普通凭据传入 `includeGlobal: false`，只接收目标会话事件及包含该目标的 `session.deleted`；删除通知只保留目标 ID，不暴露整棵树。其他全局事件（包括含定时任务回复的事件）在历史分页前和实时入队前排除，既不占页数，也不占订阅队列。

已经授权的 HTTP 订阅可在目标消失后收到自己的删除通知，发送后关闭。若删除前仍有积压，或期间断线，也可能先关闭流，由客户端的新快照请求核实目标不可用；不继续发送已失去权限的旧更新。新请求仍须验证目标存在且在凭据范围内。撤销和到期仍通过原取消信号立即关闭订阅。规则位于 domain-contracts 的会话契约，事件视图由此服务整理，HTTP 只选择已认证调用方的范围。

## 主要文件

| 文件 | 主要接口或用途 |
| --- | --- |
| [application-event-service.ts](./application-event-service.ts) | `ApplicationEventStore`、`ApplicationEventStreamOptions`、`ApplicationEventSubscription`、`ApplicationEventService` |
| [index.ts](./index.ts) | 汇总本分类的公开接口 |

## 测试与维护

事件重放、游标推进和订阅释放放在这里；执行事件如何写入会话记录由 agent 与 session/transcript 处理。

测试放在本分类同层的 `__test__/`；覆盖多个子分类的测试放在共同上层的 `__test__/`。迁移文件时同步导入、公开入口和文档链接。
