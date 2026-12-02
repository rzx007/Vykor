# 设置和运行权限资源

[permission-resource.ts](./permission-resource.ts) 导出 `PermissionResource`，通过 `client.permissions` 查询待处理请求，并用 `reply` 回复工具审批或回答 Agent 提问。回复结果来自 daemon，执行是否继续由服务端权限流程决定。

权限请求和决定由 daemon 保存，客户端快照和事件只维护其本地视图。等待 Run 的函数不会自动回复请求；界面或脚本必须提供自己的权限处理方式。

[system-resource.ts](./system-resource.ts) 导出 `SystemResource`。CLI、TUI 与 Desktop Main 用已有管理凭据通过 `client.system` 读写全局设置、读取或初始化 Profile 用户档案、查询输出样式。

运行环境和权限页面使用 `runtimeEnvironment`、`checkRuntimeEnvironment`、`permissionSettings` 和 `checkPermissionSettings`。daemon 用实际的 Agent 工作目录检查环境、隔离和路径规则。保存运行环境时，`saveRuntimeEnvironment` 同时核对读取时的配置和凭据版本。

`exportPortable` 从 daemon 获取可导出的设置数据。导入时先用 `previewPortable` 解析文件数据并读取当前基线，再用 `applyPortable` 提交选中的分类、原库和基线。daemon 核对当前配置后保存，并返回可迁移字段。可信 Desktop 页面用覆盖全部项目的凭据调用这组方法，选择和读写本机文件由 Electron 负责。

`personalization({ projectId })` 读取个性化设置。有项目 ID 时，daemon 用该 ID 核对项目并读取该项目的记忆和规则。`updatePersonalization` 写入新配置前核对调用方最后读取的原配置。编辑记忆条目使用 [项目知识资源](../knowledge/README.md)。

[provider-resource.ts](./provider-resource.ts) 的 `client.providers` 管理连接、模型默认项与连接验证。[auth-resource.ts](./auth-resource.ts) 的 `client.auth` 查询认证状态并登录或注销。daemon 保存凭据和配置，设置写入按读取时的版本核对。断开或删除统一调用 `removeConnection`，同时提交默认模型的处理方式。日常模型列表仍由 `client.runtime.listModels` 读取。

设置和权限方法放本目录，测试放在 [__test__/](./__test__)。
