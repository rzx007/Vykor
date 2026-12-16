# Agent 设置

保存管理客户端与 daemon 共用的运行环境、权限、隔离和个性化配置字段。管理客户端提交配置与读到的原值，由 daemon 核对并保存；检查结果由实际的 Agent 运行端返回。

[personal-text.ts](personal-text.ts) 定义全局指令和个人记忆的全文、文件路径和读取版本。保存时携带版本，由 daemon 核对当前目标和正文。

| 文件 | 用途 |
| --- | --- |
| [environment-settings.ts](environment-settings.ts) | 本机或 WSL 环境、权限规则、隔离与检查结果 |
| [personalization-settings.ts](personalization-settings.ts) | 记忆配置、项目指令和整理状态 |
| [mcp-settings.ts](mcp-settings.ts) | MCP 配置摘要、授权状态、保存结果和运行连接更新结果 |
| [provider-settings.ts](provider-settings.ts) | 模型目录、供应商连接、默认模型和认证状态字段 |
| [preferences.ts](preferences.ts) | 桌面和其他管理界面使用的偏好字段及并发校验输入 |
| [index.ts](index.ts) | `@vykor/domain-contracts/settings` 子入口 |

这里定义字段。项目目录、有效设置、机密值和保存状态都由 daemon 持有。新增同类数据定义放本目录，由 HTTP 协议入口转出。
