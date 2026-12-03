# 活跃执行与运行环境

管理会话运行的活动资源，并提供运行环境和密钥配置接口。

## 入口与流程

`SessionRunCoordinator` 协调排队、中断与执行资源；环境组装接入终端和隔离能力；配置函数检查运行环境、分发方式与密钥。

管理客户端通过 [HTTP 设置路由](../http/routes/environment-settings.ts) 在 daemon 核对项目路径、启动默认值和 WSL 发行版。项目配置写入后刷新闲置运行时，保存用户默认值后仍报告当前进程实际使用的配置。

`createSessionEnvironmentAcquirer({ surface, loadSecrets: false })` 为只读文件请求复用环境创建流程。CLI advanced 与其 Agent 一样使用 native 文件环境；Desktop 保留 local/WSL 选择。只读入口不要求加载 Agent 执行用的机密变量；常规 Agent、终端和后台入口保持原有默认值。

环境工厂先取回原设置基线，调整 Native/WSL 选择后再应用本次批准方式，避免 CLI 展开设置时丢失沙箱恢复信息。后台消费者使用已捕获的 `settings.permission.mode`，不按稍后的会话选择覆盖它；后台服务每次获取当前会话归属，HTTP 调用则先按当前元数据准备设置。

## 状态归属

运行中的等待与取消由协调器持有，环境由对应宿主管理，配置和密钥通过既有服务保存。

## 主要文件

| 文件 | 主要接口或用途 |
| --- | --- |
| [index.ts](./index.ts) | 汇总本分类的公开接口 |
| [run-coordinator.ts](./run-coordinator.ts) | `RunInterruptedError`、`SessionRunWorkContext`、`EnqueueRunOptions`、`EnqueueRunResult` 等 |
| [runtime-secrets.ts](./runtime-secrets.ts) | `runtimeSecretsRevision`、`loadRuntimeSecrets`、`saveRuntimeSecrets` |
| [runtime-settings.ts](./runtime-settings.ts) | `environmentFingerprint`、`inspectRuntimeEnvironment`、`validateRuntimeEnvironmentConfig`、`saveRuntimeEnvironment` 等 |
| [session-execution-environment.ts](./session-execution-environment.ts) | `createSessionEnvironmentAcquirer` |
| [session-settings-root.ts](./session-settings-root.ts) | `sessionSettingsRoot` |

## 测试与维护

活跃执行协调与环境适配放在这里；持久运行的业务准入和结算放在 application/session/execution。

测试放在本分类同层的 `__test__/`；覆盖多个子分类的测试放在共同上层的 `__test__/`。迁移文件时同步导入、公开入口和文档链接。
