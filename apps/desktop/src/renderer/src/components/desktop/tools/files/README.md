# 文件浏览

文件树、面包屑、搜索、文件预览和文件类型图标。

## 放置边界

管理文件如何被浏览与选择；代码编辑由 editor 提供，评审由 review 提供。

组件、模型、类型和 hook 按本功能共同维护。测试、测试辅助文件和基准测试统一放在同级 `__test__`，沿用被测功能的文件名。

## 主要文件

- [files-tool.tsx](files-tool.tsx)
- [file-viewer.tsx](file-viewer.tsx)
- [project-file-tree.tsx](project-file-tree.tsx)
- [file-viewer-toolbar.tsx](file-viewer-toolbar.tsx)：面包屑、渲染/源码切换、文件树及刷新操作，复用胶囊控件并允许窄面板换行。
文件树通过 Electron Main 一次获取本机工作区的递归列表，搜索框筛选整个列表。图片和文档使用本机预览，项目内文本可编辑和保存，HTML/SVG 在内置浏览器标签打开。Markdown 保留源码与渲染切换，顶部操作与文件树操作共用胶囊工具栏。

本机正文请求中末尾带斜杠的目录通过工作区服务交给系统文件管理器打开；项目外目录需使用绝对路径，仍检查配置目录和符号链接的实际位置。

[session-files.tsx](session-files.tsx) 是 Web 和 Desktop 的会话工作区入口。它用限权连接在展开目录、打开文件时调用 SDK，只传会话 ID 和相对路径。目录结果和文件标签保存在当前连接及会话的组件中，切换时取消读取。Desktop 的「本机浏览」按钮显式切回原文件工具，保留离线、编辑和系统打开能力。会话预览显示 daemon 返回的错误及截断状态。

在 Desktop 点击会话工作区外的文件链接或改动条目后，可以切换到「本机浏览」预览原文件。主进程按本机路径规则核对目标文件。预览和目录树独立加载，目录读取失败时原因显示在目录树区域。

[local-document-preview.tsx](local-document-preview.tsx) 只把已有字节发给无同源权限的文档 iframe。Desktop 使用离线本机协议，Web 使用构建产物中的独立静态入口；PDF、EPUB 和 Office 继续共用原预览器及本地 PDF 资源。

## 维护约定

新增独立子功能时同步补充 README 和父级导航。移动文件时更新导入、动态导入与测试 mock，不保留旧路径转发文件。完整规则见 [Desktop 协作约定](../../AGENTS.md)。
