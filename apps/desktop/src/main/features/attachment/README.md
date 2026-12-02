# 桌面附件的本机操作

本目录只负责系统打开、另存为，以及用户明确发起的附件存储检查、修复和清理。普通附件上传、图片及文档预览由 Renderer（绘制页面的进程）使用公开 SDK 直连 daemon，不经本目录转发。

## 主要文件

- [ipc.ts](./ipc.ts) 注册具名的系统打开、另存和存储管理入口，核对可信窗口文档、当前会话与普通凭据。
- [attachment-service.ts](./attachment-service.ts) 委派本机文件动作和显式存储管理。
- [attachment-file-service.ts](./attachment-file-service.ts) 下载已核实的附件，限制字节数，临时落盘后系统打开，或写到用户选择的保存位置，并清理临时目录。
- SDK 的 `client.attachments` 使用现有管理连接执行存储检查、修复和清理。 [附件资源](../../../../../../packages/client/src/resources/session/attachment-resource.ts)
- [attachment-support.ts](./attachment-support.ts) 定义本机读写依赖、文件名处理和错误。

## 入口与处理步骤

页面调用 `window.desktop.attachments.open` 或 `saveAs` 后，Main 核对原文档和会话绑定。Agent 目标还要核对主会话与任务；侧聊目标由 daemon 核对原父会话及临时分支归属。Main 随后以该文档的普通凭据调用 SDK 的 `getScoped` 和 `downloadScoped`，把核实后的内容交给本机文件动作。取消、切换绑定或凭据失效会停止旧读取，失效结果不再打开或保存。

设置页显式调用 `scanStorage`、`repairStorage` 或 `gcStorage` 时，服务经存储管理资源返回报告。普通上传和预览不使用这些管理连接。

## 状态与页面分工

Main 只保存本机打开所需的临时目录及清理记录。附件资产和引用由 daemon 保存，输入框草稿与上传取消状态由页面保存。页面的 [attachment-upload.ts](../../../renderer/src/stores/desktop-session/attachment-upload.ts) 捕获发起时的普通连接，上传回包丢失后先查询原草稿；图片及文档从 [attachment-read.ts](../../../renderer/src/components/desktop/image-viewer/attachment-read.ts) 有界读取，再交给页面预览。普通附件 IPC、preload 上传方法和上传事件中继已移除。

本机离线文件浏览与预览仍由工作区相关入口提供。本轮附件收口及剩余验收见 [附件直连记录](../../../../../../docs/superpowers/plans/2026-12-02-attachment-direct.md)。

## 新代码与测试

新增本机文件动作或显式存储管理放在本目录，测试放在 `__test__/`。普通上传、取消、恢复和预览逻辑放在 Renderer 对应分类；daemon 的权限、草稿及资产核对放在 Server 附件路由与应用服务。
