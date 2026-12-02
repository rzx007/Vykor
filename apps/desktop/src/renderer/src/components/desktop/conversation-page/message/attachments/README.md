# 消息附件

消息附件、图片结果及读取图片的展示。

## 放置边界

只处理消息里的附件呈现；输入前的附件操作留在 composer，图片查看器留在 image-viewer。

组件、模型、类型和 hook 按本功能共同维护。测试、测试辅助文件和基准测试统一放在同级 `__test__`，沿用被测功能的文件名。

## 主要文件

- [attachment-document-panel.tsx](attachment-document-panel.tsx)：沿用消息卡片捕获的 SDK 连接、会话和读取权限获取文档内容，读取前核实元数据，流式限制为 64 MB；不通过 Main 读取普通附件。辅助面板保留对应的 Agent 或侧聊观察，权限失效时移除已显示的文档。
- [message-attachment.tsx](message-attachment.tsx)
- [attachment-file-actions.tsx](attachment-file-actions.tsx) 提供普通附件和生成图附件共用的打开与另存为操作，点击时再次核对来源。Desktop 保留受限的本机打开与另存为；Web 通过原 SDK 连接读取 Blob，再触发浏览器下载，地址中没有凭据。
- [image-generation-message.tsx](image-generation-message.tsx) 接收助手消息和压缩记录里的生图片段。Codex 原生结果和已有工具结果共用生成状态、等待计时与原图预览。工具详情和多图布局沿用原有入口。
- [generated-image-frame.tsx](generated-image-frame.tsx) 保留原图，在本轮结果首次出现时加载像素过渡。历史消息直接显示图片。过渡无法运行或超过四秒时继续显示原图。
- [read-image-preview.tsx](read-image-preview.tsx) 只在打开 Read 工具详情时显示缩略图。成功记录从保存结果识别图片，等待中的 Read 可以用文件名显示进度。缩略图通过 `TranscriptAccess` 的原会话读取权限交给图片缓存，大图关闭或会话权限失效时释放预览。

缩略图把图片来源交给右侧查看器共用预览读取。打开图片时只传会话与消息片段标识或已有附件 ID，临时预览由查看器的读取模块管理。

## 维护约定

新增独立子功能时同步补充 README 和父级导航。移动文件时更新导入、动态导入与测试 mock，不保留旧路径转发文件。完整规则见 [Desktop 协作约定](../../../AGENTS.md)。
