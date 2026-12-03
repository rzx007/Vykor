# 插件

[plugin-resource.ts](./plugin-resource.ts) 提供 `client.plugins`。已有管理连接通过此资源列出、启停、安装、卸载和重载插件。

daemon 验证归档或 Git 来源，返回插件标识、摘要和申请权限。Desktop 页面通过文件选择获得 `File`，用 `previewArchive({ cwd, archive })` 上传该文件。确认后用 `installArchive({ cwd, archive, expectedArchiveDigest, approvedPermissions })` 发送同一个文件。daemon 对收到的内容重新算摘要，并核对本次允许的权限。CLI 负责终端交互。

市场目录包含来源列表。调用方可添加、启停或移除来源。预览后用受理操作 ID 提交安装，回包丢失后查询原操作 ID。

插件状态、安装结果和诊断由 daemon 保存。新增后端插件操作放本目录，测试放 [__test__/](./__test__/plugin-resource.test.ts)。
