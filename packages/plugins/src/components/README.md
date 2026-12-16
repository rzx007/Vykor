# 组件读取

读取插件声明的 Agent、Skill、Hook、MCP、Tool 和应用资源。

## 主要文件

| 文件 | 主要导出 |
| --- | --- |
| [agents.ts](./agents.ts) | `loadNativeAgents` |
| [app-resources.ts](./app-resources.ts) | `PluginAppResourceMetadata`、`loadPluginAppResource`、`readPluginAppResource` |
| [apps.ts](./apps.ts) | 将页面的 `mcpApp` 声明转换为工具后端和资源，核对工具映射、资源归属和安装时声明的权限。 |
| [desktop-slot-schemas.ts](./desktop-slot-schemas.ts) | 校验各个桌面位置允许的字段、能力组合和取值范围，并统一主题颜色格式。 |
| [desktop.ts](./desktop.ts) | 读取 `components.desktop` 的位置、字段和包内资源，保留每个文件的 SHA-256。交付前再次核对文件身份和字节。会话标签和工具面板分别声明能力。头部和输入区按钮只能打开同插件已经通过校验的会话标签或工具面板。 |
| [hooks.ts](./hooks.ts) | `loadNativeHooks` |
| [mcp.ts](./mcp.ts) | `loadNativeMcpServers` |
| [safe-files.ts](./safe-files.ts) | `PluginFileReadError`、`readPluginFileBytes` |
| [skills.ts](./skills.ts) | `loadNativeSkills` |
| [tools.ts](./tools.ts) | `resolveEffectiveToolPermissions`、`loadNativeToolMetadata` |

## 入口与处理步骤

主要入口或定义见 [agents.ts](./agents.ts)。

加载器按 manifest 的组件声明调用对应读取函数，先检查资源路径和内容，再返回组件或诊断。

`conversation.view` 和 `tools.panel` 中带 `mcpApp` 的页面交给 MCP Apps 宿主挂载。Native Tool 页面从插件包读取 HTML，并在 `showResult` 工具注册时关联页面。MCP 服务页面通过同插件已声明的服务读取 `resourceUri`，工具结果用该服务提供的资源 URI 定位页面。普通槽位继续按桌面资源流程加载。

`main.page` 工作台使用包内 HTML，`navigation.position` 固定为 `sidebar`，图标取自公共契约的 `DESKTOP_SIDEBAR_ICONS`。加载器把通过校验的导航信息随页面返回给侧栏。

`composer.above`、`composer.toolbar.left` 和 `composer.toolbar.right` 接受打开隔离视图的 `targetId` 按钮。`component` 声明及包内 JS 资源校验继续保留，组件仍需声明 `permissions.desktop` 中的 `nativeComponent`；当前桌面不挂载同页面组件，安装批准不会解除这项限制。

## 状态放在哪里

安装文件和安装记录由 installation 管理；加载与激活结果、运行期实例由调用方管理。

## 新代码与测试

与本目录职责一起修改的代码放在这里；跨分类的公共入口由上层目录组织。

测试位于 [`__test__/`](./__test__)；只覆盖下级分类的测试放在对应分类的 `__test__/`。
