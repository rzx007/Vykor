# 应用运行控制

协调应用是否接受操作、独占维护，以及运行状态诊断。

## 入口与流程

`DaemonOperationGate` 为普通操作和维护屏障分配使用许可；`DaemonControlService` 汇总状态和控制流程；运行检查器读取已保存的运行与投影信息。

归档和删除用 `tryEnterClosingBarrier` 先保留当前会话的关闭位置，阻止新的使用进入，再由会话命令标记 closing、中断运行并等待既有使用释放。输入目录读取和 Agent 初始化因此不会让关闭入口一直返回忙碌；它们结束后继续核验和删除。其它排他维护已经持有同一会话或工作区时仍拒绝关闭，普通配置变更与维护继续使用原 `tryEnterBarrier`，不绕过运行检查。SSE 观察本身不占用这个使用许可。

启动时的 `/health` 调用 `healthSnapshot()`，只读取会话列表和当前运行、排队数量，不遍历历史消息、运行尝试或生成诊断指标。完整历史统计仍由 `/debug/runtime` 调用 `runtimeSnapshot()` 返回，避免历史数据增加后阻塞后台连接。

市场覆盖安装在写入插件记录前取得全局空闲屏障。控制服务检查各 Agent 能否停掉目标插件，检查通过后撤销该插件应用的凭证并等待后端退出。尝试停机后，控制服务在释放屏障前标记插件目录需要重新读取。首次安装直接写入记录，下一次读取目录或准备 Run 时加载。

HTTP 插件启停、卸载和重载使用 `tryEnterDrainingBarrier` 一次性检查阻塞并取得维护许可。只有经核验的目标 App Run 及其借用可以留到许可取得后排空。排队项、正在准入的请求、其他 Agent 工作和既有维护仍会阻挡。取得许可后到插件变更结束前，同范围的新操作无法进入。

## 状态归属

进行中的许可和屏障保存在进程内，诊断事实从存储和活跃运行接口读取。

## 主要文件

| 文件 | 主要接口或用途 |
| --- | --- |
| [daemon-control-service.ts](./daemon-control-service.ts) | `DaemonControlServiceContext`、`DaemonControlService` |
| [daemon-operation-gate.ts](./daemon-operation-gate.ts) | `DaemonOperationScope`、`DaemonOperationBarrier`、`DaemonOperationLease`、`DaemonMaintenanceInfo` 等 |
| [index.ts](./index.ts) | 汇总本分类的公开接口 |
| [run-inspector.ts](./run-inspector.ts) | `RunInspectionWarning`、`RunInspectorStore`、`RunInspection`、`inspectDurableRun` 等 |

## 测试与维护

全应用互斥、就绪检查和运行诊断放在这里；单个会话的串行操作留在 session。

测试放在本分类同层的 `__test__/`；覆盖多个子分类的测试放在共同上层的 `__test__/`。迁移文件时同步导入、公开入口和文档链接。
