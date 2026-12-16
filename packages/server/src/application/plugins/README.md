# 插件安装工具

把插件安装操作接入当前应用，通过统一权限入口取得本次安装授权。

## 入口与流程

`plugin-install-tool.ts` 先让插件服务预览来源，拿到插件身份、内容摘要和申请权限，再调用 `ToolContext.requestPermission`。批准后用预览时的摘要固定待安装内容。工具与 HTTP 入口共用 `plugin-publication.ts`，同 ID 重装先由 Daemon 确认旧后端退出，再提交安装记录。发布成功后安排后台准备，能力就绪后在后续回合使用。

## 状态归属

插件内容由插件服务管理，审批状态归属当前权限请求与会话。工具只在当前调用中保存预览结果；权限拒绝、过期或运行取消时不安装。

## 主要文件

| 文件 | 主要接口或用途 |
| --- | --- |
| [plugin-install-tool.ts](./plugin-install-tool.ts) | `createPluginInstallTool` |
| [plugin-publication.ts](./plugin-publication.ts) | 为安装、启停和卸载接入同一个维护入口并发出变更通知 |

## 测试与维护

面向 Agent 的安装工具和确认衔接放在这里；默认安装实现放在 default-services/extensions，会话授权放在 session/plugins。

测试放在本分类同层的 `__test__/`；覆盖多个子分类的测试放在共同上层的 `__test__/`。迁移文件时同步导入、公开入口和文档链接。
