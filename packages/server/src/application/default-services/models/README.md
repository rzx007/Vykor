# 模型与供应商默认服务

管理模型目录、供应商配置、密钥请求头、连接测试和模型容量。

## 入口与流程

模型服务合并目录与自定义配置；供应商服务处理增删与认证配置。连接测试经具备管理权限的 HTTP 请求进入 daemon，从已保存的配置和目标供应商的凭据查询上游模型列表，只返回验证结果。`OPENAI_API_KEY` 只用于检测 OpenAI。登记了相同环境变量的网关用各自保存的密钥检测。

限权会话的模型选择列表可以先读磁盘或内置目录，并在后台刷新。目录缺少当前默认模型时，等刷新结果再响应。Codex 查询与目录读取并发，仍核对当前登录。创建会话和修改模型配置使用常规校验路径。

移除连接时先核对确认时的配置和凭据版本，以及替代模型。关闭旧运行时后，一次保存供应商列表和默认模型，再清理凭据。凭据清理失败会尝试恢复设置，并报告实际结果供界面重新读取。

Codex 模型选择列表由 `codex-model-list.ts` 使用当前登录查询。成功结果（包括空列表）保存在服务实例内，只在网络请求失败且凭据相同时复用。登录失效时清除缓存。

## 状态归属

供应商配置与凭据分别通过配置、认证服务保存。成功验证记录由 daemon 的供应商服务实例持有，读取时复核配置和凭据是否变化。重启后需要重新验证。

## 主要文件

| 文件 | 主要接口或用途 |
| --- | --- |
| [catalog-provider-mapping.ts](./catalog-provider-mapping.ts) | `readCatalogProvider`、`catalogProviderModelIds`、`reasoningEffortsFromModel`、`catalogModelEntry` 等 |
| [credential-validation.ts](./credential-validation.ts) | `CredentialValidationInput`、`validateProviderCredential` |
| [model-limit-resolution.ts](./model-limit-resolution.ts) | `ModelLimitKind`、`ModelLimitResolutionInput`、`createModelMetadataResolvers`、`resolveModelLimit` |
| [model-service.ts](./model-service.ts) | `createDefaultModelService` |
| [provider-connection-test.ts](./provider-connection-test.ts) | `createProviderConnectionChecks`，读取保存的连接、执行验证并核实验证记录 |
| [provider-removal.ts](./provider-removal.ts) | `removeProviderConnection`，核对目标、切换默认模型和清理凭据 |
| [provider-secret-headers.ts](./provider-secret-headers.ts) | `prepareSecretProviderHeaders` |
| [provider-service.ts](./provider-service.ts) | `createDefaultProviderService`、`ProviderMutationError` |

## 测试与维护

模型映射、供应商兼容处理、连接验证与容量规则放在这里，密钥通过既有认证接口读写。

测试放在本分类同层的 `__test__/`；覆盖多个子分类的测试放在共同上层的 `__test__/`。迁移文件时同步导入、公开入口和文档链接。

createModelMetadataResolvers 的容量和 effort 查询保留创建快照；validateModelSelection 则可接收现有当前配置读取器，复用会话的 validateRequestSelection。子环境申请前与每轮模型准备均经同一端口验证；目录不可用或模型已撤销时明确失败，不静默换模型。

`createModelMetadataResolvers` 还提供 `resolveModelImageSupport`，复用附件的模型和供应商能力判断。每轮按所选模型查询，只有明确支持原生图片时返回 `true`；纯文本模型和能力未知的模型返回 `false`。目录和自定义供应商信息沿用创建时的快照，运行层将结果交给查询引擎处理本次请求中的历史图片。
