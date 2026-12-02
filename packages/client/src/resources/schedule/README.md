# 定时任务

[schedule-resource.ts](./schedule-resource.ts) 提供 `client.schedule`。调用方把已有凭据交给 `VykorClient`，读写方法复用同一连接和协议检查。

- `getStatus({ signal })` 读取任务数量、执行数量和未读数量。
- `activity({ signal })` 订阅定时运行。每次订阅或重连先返回当前未读和执行中的运行，再返回后续变化。

- `list({ status }, { signal })` 按任务状态筛选，省略筛选条件时返回全部任务。
- `listRuns({ taskId, unread, limit }, { signal })` 可按任务、未读状态和数量筛选运行记录。
- `setRunUnread({ runId, unread }, { signal })` 更新运行的未读状态。
- `create(input, { signal })` 保存任务。`update({ taskId, expectedUpdatedAt, ...patch }, { signal })` 用读取任务时的 `updatedAt` 确认编辑基线，暂停和恢复也用此方法。`remove({ taskId }, { signal })` 删除任务。

需要在丢回包后核对新建结果时，先从当前连接取得 `libraryID`，生成 `requestId`，再传 `create(input, { creation: { libraryID, requestId }, signal })`。保留原请求和原输入。回包不明时，用 `reconcileCreate({ libraryID, requestId }, { signal })` 查询。只有收到 `not_received` 才能再次提交原请求。收到 `accepted` 时，有 `task` 就展示原任务，无 `task` 表示已受理且任务已不存在。

只获准访问部分项目的 Desktop 窗口可以管理这些项目中的任务。历史和活动只显示通过实际运行会话核实权限的记录。删除任务时，后台会同时核对关联历史的权限。立即运行的回执提供原运行 ID。

立即运行前先调用 `prepareRun({ taskId }, { signal })`，保留返回的记录，再用 `trigger(prepared, { signal })` 派发。回包未到时，用 `reconcileRun(prepared, { signal })` 查同一库、任务和请求。已受理时 daemon 返回原运行 ID 和当前可用的运行记录。只有核对返回 `not_received` 时才重新派发同一条记录。换库或核对失败时保留记录待核对。

daemon 保存任务、运行记录和新建及立即运行的受理结果，执行筛选并核对权限。SDK 返回读写结果，调用方负责当前列表的显示与刷新。定时任务方法放在本目录，传输测试放在 [__test__/](./__test__/schedule-resource.test.ts)。
