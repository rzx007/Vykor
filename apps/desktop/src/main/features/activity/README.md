# 会话删除与原生引用

`session-deletion-subscription-service.ts` 负责 Main 的原生会话引用撤销。可信顶层文档拿到普通会话凭据时，Main 用原管理连接接收会话删除事件。重连会补收丢失事件，切换或关闭顶层文档会取消旧订阅。会话删除时撤销该窗口持有的原生引用。

普通侧栏、运行和目标活动由 daemon 的 [限权活动路由](../../../../../../packages/server/src/http/routes/session-activity.ts)提供。Web 与 Desktop 都用普通凭据订阅。后台先给当前基线，再发已获准会话的变化。重连重新核实基线，页面在重放时不发送通知。

定时活动由 renderer 用 [定时任务 SDK](../../../../../../packages/client/src/resources/schedule/README.md) 直接订阅。Main 的托盘模块独立核实通知和审批目标，沿用实际任务和运行记录校验导航。普通会话摘要标记当前运行是否归定时任务负责，避免同一次结果弹出两次。

原生撤销测试放在本目录的 `__test__/`。页面和通知数据的投影放在 renderer 会话状态及共享活动类型处。
