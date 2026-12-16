# 会话插件与应用操作

管理会话插件选择、能力授权、插件应用调用、通知与历史展示记录读取。

## 入口与流程

选择与策略模块确定本次运行可用能力。菜单从会话目录选择页面，历史工具结果从已保存的成功调用定位页面。两个入口都按同一会话和槽位声明打开应用。应用服务核对持久记录与可信宿主绑定，工具调用通过会话接单，资源读取单独检查权限。历史展示记录仅供读取。

HTTP 和聊天内的插件变更共用 Daemon 维护入口。会话运行时持有的插件在停用、卸载和同 ID 重装前会封住新借用、撤销旧的 App 凭证并确认后端退出，然后提交安装记录。只有原生工具和技能的插件按插件 ID 检查占用，其他插件在执行或引用尚未可靠追踪时按原有范围判断。目标忙时返回 `409`，由用户在相关工作结束后重试。

已核实的纯桌面扩展由桌面目录管理。复制安装经过内容核实后，可在普通会话运行时提交变更。桌面目录发布新修订，旧修订的资源请求随即失效。含会话 App 的插件仍由会话运行时管理。

退出确认失败时保留旧安装记录，继续阻止借用该后端，用户可重试对应变更。已经提交的安装记录触发后台准备，就绪的能力进入后续回合。

全局插件设置与手动重新加载沿用按范围维护。会话的 `pluginsEnabled` 实际变化时，维护范围只包含当前会话。设置输入校验失败、已有工作阻止维护、重复保存同一会话插件开关值时，原 App 凭证继续有效。

## 状态归属

插件选择与应用记录保存在会话和插件存储中。会话 Agent 保存凭证和后端连接，模型工具、应用操作和资源订阅都使用这个 Agent。普通回合读取最近发布的能力清单，显式使用插件时可以等待该目标完成准备。覆盖安装在停止目标插件前撤销其旧凭证，较早开始的应用读取也会核对这次变更。其他应用继续使用原凭证和连接。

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
