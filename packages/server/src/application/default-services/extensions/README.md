# 扩展默认服务

实现插件、市场、Hook 和输出风格的应用接口。

## 入口与流程

默认工厂读取可用扩展；插件与市场服务完成来源预览、确认和安装更新；Hook 与输出风格服务返回可用配置。

本地目录、链接、ZIP、Git 和市场安装共用安装记录的写入入口。同 ID 安装需要先确认旧后端退出，包括安装记录已被旧版本删除的情况。卸载先验证安装记录并关闭运行时，确认后再删除记录。退出确认失败时保留原有安装状态。

## 状态归属

安装内容与来源记录由插件和配置服务管理，本目录将结果转换为应用接口返回值。

## 主要文件

| 文件 | 主要接口或用途 |
| --- | --- |
| [desktop-contributions.ts](./desktop-contributions.ts) | 按启用范围选择同名插件，核对安装包、权限和资源。普通读请求带目录修订号、安装范围、包摘要和资源 ID。读取前后核实安装记录；每条目录贡献只携带声明且实际获批的能力。 |
| [hooks-service.ts](./hooks-service.ts) | `createDefaultHooksService` |
| [marketplace-service.ts](./marketplace-service.ts) | `MarketplaceServiceOptions`、`createMarketplaceService`、`PluginMarketplaceService` |
| [output-style-service.ts](./output-style-service.ts) | `createDefaultOutputStyleService` |
| [plugin-archive-upload.ts](./plugin-archive-upload.ts) | 暂存本次上传的插件包，交给预览或安装处理，随后清理临时目录。 |
| [plugin-service.ts](./plugin-service.ts) | `PluginArchiveFailure`、`createDefaultPluginService` |

## 测试与维护

扩展目录查询、安装适配和默认接口实现放在这里；当前会话的插件授权与应用操作放在 session/plugins。

测试放在本分类同层的 `__test__/`；覆盖多个子分类的测试放在共同上层的 `__test__/`。迁移文件时同步导入、公开入口和文档链接。
