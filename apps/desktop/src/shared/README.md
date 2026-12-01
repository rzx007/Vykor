# 桌面共享契约

主进程、preload 和 renderer 在这里共享请求/结果类型与不依赖 UI 的校验。

[session-view.ts](./session-view.ts) 把 SDK 的会话读取结果转成共用的桌面显示类型，供 Main、Web 和 Desktop 使用。

[read-workflows.ts](./read-workflows.ts) 用获准会话的工作流查询结果生成编排面板的数据，细节暂不可读时仍可显示已经核实的运行摘要。

[desktop-extension-types.ts](./desktop-extension-types.ts) 定义桌面扩展的目录快照、选择、布局、窗口上下文及 IPC 类型。

[desktop-extension-methods.ts](./desktop-extension-methods.ts) 列出桌面扩展可以请求的方法和参数。窗口与主进程按同一份清单检查请求，主进程按当前视图的权限返回可用方法。

`ipc-channels.ts` 汇总调用通道；`desktop-api-contract.ts` 定义 `window.desktop`。业务种类分别在对应 `*-types.ts` 文件中维护。

`business-data-types.ts` 定义已知恢复键、记录版本和异步读写/刷新接口；`business-data-schema.ts` 复用 composer 草稿、待提交请求、笔记草稿和图片区域格式，主进程在读写前校验。这里不持有正文状态、不操作磁盘，也不导入 renderer store 或组件。

新增跨进程契约放对应业务的类型文件；纯校验可放同分类 schema 文件，测试放 `__test__/`。实际流程入口见主进程 `features` 各目录 README。

`maintenance-settings-types.ts` 的整根预检只返回路径、数量、冲突和影响；宿主 home/profile 不是 renderer 请求字段。business-data 的导出失败恢复通知只能从主进程发出，不提供 renderer 解锁接口。

`browser-annotation-context.ts` 解析用户消息中的浏览器批注附录，供桌面正文显示、搜索和扩展会话读取使用同一可见文本边界。
