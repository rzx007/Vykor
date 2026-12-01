# 普通会话直连 daemon · 阶段二实施记录

从 `codex/desktop-daemon-direct-phase-1` 的 `cfe644d02` 开始，工作区干净。[迁移设计](../specs/2026-11-30-desktop-daemon-direct-connection.md) · [启动与签发凭据](./2026-12-01-desktop-daemon-direct-phase-1.md#从仓库启动)

## 2A 会话文件

Web 选中会话后打开「会话文件」。Desktop 会话内在工具面板打开文件，默认从 daemon 读取。列表和文本由 `client.file` 转调原 `client.files`。daemon 用阶段一的项目规则核对目标，按会话实际执行目录处理路径和读取限制，回复前再次检查授权。

文件树逐层加载，标签只属于当前连接和会话。预览用纯文本显示，保留读取错误和截断提示。本机浏览、编辑、文档渲染和系统打开继续使用 Desktop 的本机文件工具。会话文件不可用时，可由用户从面板选择「本机浏览」。

## 2B 会话读取

接入已鉴权的库身份和单会话快照、事件、详情。SDK 复用已有的同步算法，Web 与 Desktop 使用共用会话视图转换。Desktop 保留 Main 的原生绑定及写操作。
