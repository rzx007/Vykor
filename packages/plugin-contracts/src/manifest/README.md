# Manifest 公共字段

定义插件 manifest、公用限额及字段检查。

## 主要文件

| 文件 | 主要导出 |
| --- | --- |
| [desktop.ts](./desktop.ts) | 提供桌面贡献清单、已开放位置和侧栏图标名。`indexDesktopSlots` 检查位置、插件内的 ID 冲突及简单设置字段。声明默认值和保存值均使用 `isDesktopSettingValue` 校验。 |
| [limits.ts](./limits.ts) | `PLUGIN_APP_MANIFEST_LIMITS`、`PLUGIN_APP_RESOURCE_LIMITS`、`PLUGIN_APP_DATA_LIMITS` |
| [manifest.ts](./manifest.ts) | `PluginAppResourceDefinition`、`PluginAppNativeToolDefinition`、`PluginAppToolPolicyDefinition` |
| [validation.ts](./validation.ts) | `ValidationResult`、`isPluginAppResourceUri`、`validatePluginAppManifest` |

## 入口与处理步骤

插件作者通过 `DesktopSlotDeclarations` 查看每个位置接受的字段。设置页只接受 `render`。浮窗声明 `followSession: true` 后可以申请会话能力。插件加载器验证实际 JSON，类型检查会核对它接受的字段与这里的声明是否一致。

输入框组件的声明和类型继续保留；当前桌面不支持在主页面执行插件组件。已有按钮可打开隔离视图。 [桌面扩展说明](../../../../apps/desktop/src/renderer/src/components/desktop/shell/desktop-extensions/README.md)

来源和安装模块引用这些定义，对输入字段与限额执行纯校验，再决定是否进入后续处理。

## 状态放在哪里

这里只保存类型、常量和纯函数定义；安装记录、文件内容及运行连接由消费方管理。

## 新代码与测试

与本目录职责一起修改的代码放在这里；跨分类的公共入口由上层目录组织。

测试位于 [`__test__/`](./__test__)；只覆盖下级分类的测试放在对应分类的 `__test__/`。
