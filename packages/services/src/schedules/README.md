# 定时计划与执行历史

保存定时计划、执行历史，并计算下一次触发时间。

## 入口与流程

ScheduleRepository 管理计划和运行记录；recurrence 校验一次性时间、RRULE 和时区，并按当前时间计算下次执行。

创建运行记录时，发往已有对话的 `chat` 任务会在同一个存储事务里核对对话是否存在并保存其 ID，因此执行前检查失败或对话已归档时，结果提醒仍能返回原对话。`standalone` 任务会创建新对话，只有执行器报告实际创建的对话后才建立关联；不使用任务来源对话代替。删除对话时，运行关联会清空，已有对话任务会暂停，后续回调不会重新关联已删除的对话。

立即运行先在同一个事务中保存请求标识和排队记录。重复提交同一标识返回原运行，任务删除后仍可核对原请求是否已受理。编辑任务时，存储事务会比较客户端读到的更新时间和当前版本。每次成功更新都会推进该时间，包括同一毫秒里的多次更新。

## 状态归属

计划与执行历史保存在 SQLite，唤醒计时器和任务执行由守护进程管理。

## 主要文件

| 文件 | 主要接口或用途 |
| --- | --- |
| [commands.ts](./commands.ts) | `CreateScheduledTaskInput`、`UpdateScheduledTaskInput`、`CreateScheduledRunInput` 等 |
| [index.ts](./index.ts) | 汇总本分类的接口 |
| [recurrence.ts](./recurrence.ts) | `ScheduledRecurrence`、`NextOccurrenceOptions`、`validateScheduledRecurrence` 等 |
| [schedule-records.ts](./schedule-records.ts) | `encodeScheduleValue`、`withoutUndefined`、`scheduledTaskFromRow` 等 |
| [schedule-repository.ts](./schedule-repository.ts) | `ScheduleRepository` |

运行记录保存执行前核实的原始项目标识。即使运行失败没有创建会话、另建工作树会话或之后删除了会话，daemon 仍可以用原始项目核对受限窗口能否读取或删除这段历史。旧记录保留空值，读取时可用其仍存在的会话核对。

## 测试与维护

计划存储、重复规则和记录转换放在这里，何时唤醒及如何进入会话由应用层处理。

测试放在所属分类同层的 `__test__/`；覆盖多个子分类的测试放在共同上层的 `__test__/`。迁移时同步导入、公开入口、资源地址和文档。
