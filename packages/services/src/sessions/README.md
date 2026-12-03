# 会话记录与标题

保存会话属性、工作树绑定，并提供默认标题识别与标题生成。

## 入口与流程

SessionRepository 读写会话及工作目录关联；标题函数判断占位标题，再从输入文本提取有限长度的首句，供创建与首轮输入使用。

普通会话创建先保存目录计划。仓库把计划完成和会话写入放在同一次事务，并核对工作目录与计划一致。旧 Desktop 工作树继续使用已登记、尚未绑定的记录，仓库核对项目、分支和实际目录后保存会话。

## 状态归属

会话事实保存在共享状态与 SQLite，工作树目录及活跃执行由应用层管理。

清理工作目录时，仓库保存原会话绑定、允许清理标记和目录核验状态。应用层确认 Git 结果后，仓库在一次更新内清除原绑定并记录已清理。daemon 重启后仍能按原目录编号核对结果。

memory 会话由本仓库在真正创建记录时生成私有的 `memorySessionNonce`，用于区分同 ID 的不同内存记录。父子会话和历史分支各有新标记，更新元数据保留原标记，持久记录不继承它。此标记不表示客户端授权；HTTP 授权模块另存归属并核对，公开返回转换会移除该字段。

## 主要文件

| 文件 | 主要接口或用途 |
| --- | --- |
| [commands.ts](./commands.ts) | `CreateSessionInput`、`UpdateSessionInput`、`ClearSessionWorktreeBindingInput` 等 |
| [index.ts](./index.ts) | 汇总本分类的接口 |
| [session-repository.ts](./session-repository.ts) | `SessionRepositoryOptions`、`SessionRepository` |
| [title.ts](./title.ts) | `isPlaceholderSessionTitle`、`formatSessionTitle` |

## 测试与维护

会话属性、工作树绑定与标题规则放在这里，消息内容和会话树历史操作放在 conversations。

测试放在所属分类同层的 `__test__/`；覆盖多个子分类的测试放在共同上层的 `__test__/`。迁移时同步导入、公开入口、资源地址和文档。
