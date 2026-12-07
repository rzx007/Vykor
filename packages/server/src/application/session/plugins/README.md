# 会话插件与应用操作

管理会话插件选择、能力授权、插件应用调用、通知与历史展示记录读取。

## 入口与流程

选择与策略模块确定本次运行可用能力。菜单从会话目录选择页面，历史工具结果从已保存的成功调用定位页面。两个入口都按同一会话和槽位声明打开应用。应用服务核对持久记录与可信宿主绑定，工具调用通过会话接单，资源读取单独检查权限。历史展示记录仅供读取。

HTTP 启用、禁用、卸载和重新加载插件时，Daemon 先检查维护范围内的 Run 和占用。已有的其他工作会让请求返回 `409`，目标 App 操作和凭证继续有效。取得维护许可后，Daemon 阻止同范围的新操作，撤销目标 App 凭证并中断仍在执行的目标操作。等待目标 Run 及其使用许可释放后再改插件。

插件启停或卸载已保存、运行时清理仍未确认时，HTTP 返回 `500 plugin_change_saved`。客户端可重新读取安装状态，确认已保存的变更。

全局插件设置先校验请求，再走同一个维护入口。会话的 `pluginsEnabled` 实际变化时，维护范围只包含当前会话。设置输入校验失败、已有工作阻止维护、重复保存同一会话插件开关值时，原 App 凭证继续有效。

## 状态归属

插件选择与应用记录保存在会话和插件存储中。会话 Agent 保存凭证和后端连接，模型工具、应用操作和资源订阅都使用这个 Agent。读取应用目录和准备模型请求负责加载市场变更。覆盖安装在停止目标插件前撤销其旧凭证，较早开始的应用读取也会核对这次变更。其他应用继续使用原凭证和连接。

## 主要文件

| 文件 | 主要接口或用途 |
| --- | --- |
| [plugin-app-admission-error.ts](./plugin-app-admission-error.ts) | `PluginAppAdmissionError` |
| [plugin-app-assembly.ts](./plugin-app-assembly.ts) | `assemblePluginApps` |
| [plugin-app-conversation-service.ts](./plugin-app-conversation-service.ts) | `PluginAppConversationService` |
| [plugin-app-host-binding.ts](./plugin-app-host-binding.ts) | `pluginAppHostBinding`、`pluginAppHostInvocation` |
| [plugin-app-inputs.ts](./plugin-app-inputs.ts) | `parsePluginAppSource`、`parseOpenPluginAppInput`、`parseClosePluginAppInput`、`parsePluginAppToolRequest` 等 |
| [plugin-app-notifications.ts](./plugin-app-notifications.ts) | `PluginAppNotifications` |
| [plugin-app-operation-executor.ts](./plugin-app-operation-executor.ts) | `PluginAppOperationExecutor` |
| [plugin-app-operation-service.ts](./plugin-app-operation-service.ts) | `pluginAppRequestId`、`pluginAppFingerprint`、`verifiedAppAction`、`PluginAppOperationOptions` 等 |
| [plugin-app-policy.ts](./plugin-app-policy.ts) | `MAX_SESSION_PLUGIN_APPS` |
| [plugin-app-query-models.ts](./plugin-app-query-models.ts) | `PluginAppAvailability`、`PluginAppResponse`、`PluginAppListResponse`、`PluginAppActionResponse` 等 |
| [plugin-app-static-resources.ts](./plugin-app-static-resources.ts) | `verifiedStaticAppResources` |
| [plugin-lifecycle.ts](./plugin-lifecycle.ts) | `PluginLifecycleScope`、`PluginLifecycle` |
| [session-plugin-app-service.ts](./session-plugin-app-service.ts) | `PluginAppBackendDescriptor`、`SessionPluginAppCatalogue`、`PluginAppLeaseAuthority`、`PluginAppCurrentFacts` 等 |
| [session-plugin-capability-service.ts](./session-plugin-capability-service.ts) | `SessionPluginCapabilityServiceContext`、`SessionPluginCapabilityService` |
| [session-plugin-selection.ts](./session-plugin-selection.ts) | `InputPluginScope`、`RunPluginSelection`、`capturePluginSelectionPolicy`、`emptyPluginScope` 等 |

历史展示记录服务保留在本分类，只读取已保存的历史记录。迁移该服务时要同步 `pnpm check:retired-ui` 中的依赖检查。

## 测试与维护

会话范围的插件策略、绑定和应用操作放在这里；插件安装与市场实现放在 default-services/extensions。

测试放在本分类同层的 `__test__/`；覆盖多个子分类的测试放在共同上层的 `__test__/`。迁移文件时同步导入、公开入口和文档链接。
