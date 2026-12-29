# 插件管理

插件列表、详情、编辑、模板和快速开始。

## 放置边界

插件业务集中于此；常驻应用由 shell/plugin-apps 承载；会话工具结果在 conversation-page/message 渲染。

组件、模型、类型和 hook 按本功能共同维护。测试、测试辅助文件和基准测试统一放在同级 `__test__`，沿用被测功能的文件名。

## 主要文件

- [plugin-manager.tsx](plugin-manager.tsx)
- [plugin-detail.tsx](plugin-detail.tsx) 在已安装详情展示这个插件的入口和偏好。
- [plugin-preferences.tsx](plugin-preferences.tsx) 只读取当前插件声明的字段和设置视图。未声明偏好的插件只展示它提供的功能。
- [plugin-display-locations.tsx](plugin-display-locations.tsx) 按当前插件已核实的声明分组展示窗口剪影和入口。工作台打开对应页面，浮窗的打开与重启恢复在详情内操作，造型、主题和品牌跳到外观页对应字段。
- [plugin-editor.tsx](plugin-editor.tsx)
- [install-permission-fields.tsx](install-permission-fields.tsx) 用于归档、Git 和市场插件安装确认。

## 维护约定

新增独立子功能时同步补充 README 和父级导航。移动文件时更新导入、动态导入与测试 mock，不保留旧路径转发文件。完整规则见 [Desktop 协作约定](../../AGENTS.md)。

市场浏览与来源管理由 `marketplace.tsx` 承载。安装页用当前工作台连接提交归档、Git 或市场预览，并以原预览声明筛选用户勾选的可选会话权限。daemon 核对安装内容和获准权限并保存新版本。归档和 Git 安装回包丢失时只刷新同一连接的插件列表，并提示结果待核对。

研究与写作、演示文稿等插件统一通过市场或普通插件包安装。已安装记录沿用普通插件的列表、详情、启用、禁用和卸载操作。顶部菜单由 `plugin-manager.tsx` 打开系统文件选择器，工作台通过 SDK 发送文件内容，daemon 复核预览时的内容摘要后才安装。用户取消、切换项目或更换连接会使未确认的预览失效。

市场与已安装共用 plugin-detail.tsx 的详情主体；marketplace-detail.tsx 只负责把目录展示信息与安装入口接入详情，不构造已安装状态或绕过权限判断。两处列表复用 shared/plugin-catalog.tsx，描述统一单行省略。

市场详情从当前插件快照读取已安装状态；使用示例不依赖本次页面的安装回执，仍检查来源、版本、启用状态和缺失权限。

插件详情使用 [plugin-ai-editor.tsx](./plugin-ai-editor.tsx) 读取并保存模型、每日用量、助手资源和后台权限。编辑表单带有当前安装的版本标记，其他窗口修改后须重新读取。已保存授权由[插件 AI 服务](../../../../../../../../../packages/server/src/application/plugin-ai/README.md)管理。
