# @rzx/client

开发者站点提供可运行的示例、协议说明和 API 参考。API 参考由两个公开入口的发布声明生成。 [Vykor Client SDK 文档](https://rzx007.github.io/Vykor/client-sdk/)

连接已有 Vykor daemon 的 SDK。网页、IDE 和 Node 脚本可创建会话、提交输入、处理权限、控制运行并读取结果。执行与持久化由 daemon 负责。

## 安装与连接

```bash
npm install @rzx/client
```

发布包包含 ESM JavaScript 和类型声明，运行时不要求安装本仓库或其他 `@vykor/*` 包。Node.js 要求 >= 20.3；浏览器使用标准 fetch。

```ts
import { VykorClient } from "@rzx/client";

const client = new VykorClient({
  baseUrl: "http://127.0.0.1:8787",
  token: process.env.VYKOR_TOKEN,
});
const providers = await client.runtime.listModels();
console.log(providers.flatMap(provider => provider.models));
const defaults = await client.runtime.getDefaults({ cwd: "/workspace" });
const commands = await client.runtime.listCommands({ cwd: "/workspace" });
```

地址、token、可用模型和服务端工作目录由调用方提供。构造客户端不发送请求、不启动后台，也不改变全局配置。首次资源请求会检查 daemon 的协议版本；SDK 版本与 CLI 版本可以不同，通信协议必须相同。

限权会话发送输入后，用 `client.session.waitForRun({ sessionID, runID }, { signal })` 等待指定执行并读取 `{ run, messages }`。断线后先核对会话库，再从快照恢复。取消信号结束本地等待。需要停止后台执行时，用 `client.session.interrupt({ sessionID, expectedRunId: runID })`。应用负责处理待审批请求。 [第一个 Agent 任务](https://rzx007.github.io/Vykor/client-sdk/getting-started/first-run/) · [权限处理](https://rzx007.github.io/Vykor/client-sdk/guides/permissions/)

## 公开资源

| 实例资源 | 作用 |
| --- | --- |
| `protocol` | 健康检查、能力查询与协议兼容检查 |
| `runtime` | 只读查询运行默认值、命令目录、已有模型、Agent persona、技能和会话 MCP 状态 |
| `sessions` | 创建/配置、输入准入与队列、运行中断/恢复、分叉/回退、Goal、历史/结果/用量、归档/删除 |
| `permissions` | 查询待处理请求，回复工具审批或回答 Agent 提问 |
| `attachments` | 上传、读取、下载和删除附件，使用管理连接检查、修复和清理附件存储 |
| `jobs` | 查询、读取、等待、输入和取消后台任务及子任务 |
| `schedule` | 用已有管理凭据读写定时任务、运行请求和未读状态 |
| `system` | 用已有管理凭据读写设置，核对 Agent 运行环境与权限，导入或导出配置 |
| `providers`、`auth` | 管理 Provider 配置和登录，按原连接核对保存或授权结果 |
| `knowledge` | 用已有管理凭据查询与编辑项目记忆、事实和上下文，启动记忆整理 |
| `projects` | 查看和管理登记项目、项目可用性与 Git 分支 |
| `development` | 查询 Hook、Git 状态与会话工作区改动 |
| `channels` | 查询渠道运行和投递状态，管理飞书接入和允许名单 |
| `mcp` | 管理 MCP 配置、核对当前会话连接、发起和观察 OAuth 授权 |
| `maintenance` | 检查存储和服务状态，管理用量、清理、诊断和备份 |
| `plugins` | 查询、安装、启停、卸载和重载插件 |
| `skills` | 查询官方技能市场、安装并删除技能 |
| `events` | 查询历史事件和订阅 SSE（服务端持续推送的事件） |
| `files` | 按会话读取目录、文件信息和 UTF-8 文本，查找文件名与内容 |
| `session` | 限权会话的创建、提交、等待指定 Run、持续观察和消息读取 |
| `file` | 用对象参数读取会话目录和文本，复用 `files` |
| `desktopExtensions` | 用限权凭据读取获准扩展目录、资源及目录修订 |
| `pluginApps` | 使用可信宿主的管理连接获取 MCP Apps 会话目录和派发回执 |
| `sessionAccess` | 由可信宿主签发、关闭和撤销限权连接 |
| `terminal` | 管理 daemon 机器上的终端进程、输入和输出 |

普通会话客户端可用 `session.messagePartImage({ sessionID, messageID, partID }, { signal })` 读取成功的 Read 工具结果中的图片。此方法要求限权凭据和 `scopedSessionReads` 能力版本 3。返回原始 `Response`，界面可用 `response.blob()` 取得图片。

`desktopExtensions.catalog({ signal })` 返回带修订号的获准目录。`readResource({ pluginId, scope, resourceId, expectedPackageDigest, revision }, { signal })` 返回资源描述和 `Uint8Array` 字节。`subscribe({ signal })` 第一次报告当前修订，之后报告变更。断开即暂停旧目录授权，建立新订阅后重新读取目录。由可信 Main 或 CLI 明确签发扩展读权，凭据留在可信页面。

`files` 通过 daemon 的实际会话工作区执行只读操作，按项检查路径和权限；调用方不提供宿主目录。支持 `list`、`stat`、`readText`、`find`、`search`，读取和搜索有上限并返回 `truncated`；使用前检查 `sessionFiles` 能力。

目录最多采集 4000 个候选项（含截断探针），只对受限集合排序；API 无法表示的 POSIX 枚举项会被跳过，用户直接传非法路径仍返回 400。正文在打开文件后重新授权，再从同一已打开对象读取；缺少安全读取或有界枚举能力时返回 501。

正文读取当前支持有 `/proc` 的 Linux/WSL，以及可用 PowerShell 和 `fsutil` 校验的本地 NTFS 单硬链接文件；WSL 目录扫描还需 Bash 与 GNU coreutils 9+。其他 Windows 卷、UNC 和 macOS 暂不支持正文读取。 [工作区文件指南](https://rzx007.github.io/Vykor/client-sdk/guides/files/)

`runtime.getDefaults({ cwd })` 返回指定工作目录的模型、提供商、审批和工作模式等默认值。省略 `cwd` 时读取全局默认值。目录路径由 daemon 解释。 `runtime.listCommands({ cwd })` 返回该目录的命令列表。模板命令可作为技能引用随普通消息发送，界面动作和会话操作由调用方映射到对应入口。两种读取都使用已配置的 daemon。

`schedule.getStatus({ signal })` 读取任务和运行汇总，`schedule.list({ status }, { signal })` 按状态查任务，`schedule.listRuns({ taskId, unread, limit }, { signal })` 查运行历史。daemon 使用连接已有的管理凭据核对访问权限。

立即运行前保存 `schedule.prepareRun({ taskId })` 的结果，再把原记录交给 `schedule.trigger(prepared)`。回包丢失后用 `schedule.reconcileRun(prepared)` 查受理结果，确认 `not_received` 后才用原记录重新派发。 [定时任务资源](src/resources/schedule/README.md)

会话快照、reducer（合并快照和事件的函数）、选择函数及同步控制器从根入口导出，供不同界面共用一套恢复流程。请求 metadata 与工具输入/输出保留扩展数据。

CLI、TUI 和 Desktop 与第三方共用 SDK 资源。Desktop 本地便签与其他桌面功能走各自的产品入口。 [公开契约](https://rzx007.github.io/Vykor/client-sdk/reference/overview/) · [首方接入](https://github.com/rzx007/Vykor/blob/main/docs/product-surface-integration.md)

## 可选本机服务管理

需要程序管理本机后台时，显式使用 Node 专用入口 `@rzx/client/service`。`Service.discover()` 只查找已有实例，`Service.ensure()` 可启动本机 CLI，`Service.stop(endpoint)` 只停止匹配的登记实例。启动功能需要在调用方项目另装 `@rzx/ohs`；普通远程连接不需要它。

Node 服务入口提供参数、启动锁和进程归属检查。 [本机服务管理](https://rzx007.github.io/Vykor/client-sdk/guides/local-service/)

## 状态与调用流程

```text
应用 -> VykorClient Resource -> 协议握手与 HTTP -> daemon
应用 <- 选择函数 <- reducer <- 快照 + SSE <- daemon
```

Session、Input、Message、Run、Task、Permission 和事件游标由 daemon 持久保存。SDK 维护这些记录的本地视图，断线后重新读取快照并继续同步；草稿、当前选中项、窗口及连接提示由各产品保存。界面不直接读取数据库，不另建 Run 对账或 Agent 执行逻辑。

单会话同步遇到已无法补读的临时输出时，支持恢复的 daemon 会在原连接上通知 SDK 重新获取快照。SDK 核对会话、会话库和进度后更新视图，跳过快照已包含的事件。成功恢复期间仍显示已连接。原始 `client.events.stream()` 和全局同步只按事件消费，不协商快照恢复。

首次会话快照和断线恢复遇到网络错误、HTTP 5xx（501 除外）、408、425 或 429 时退避重试。全局首次历史回放失败直接抛出错误。会话库标识发生变化或已提供的标识消失时，同步以 409 结束。权限、资源等不可重试的 HTTP 错误保留 `VykorApiError` 的 `status` 和 `body`，由调用方处理。

## 目录与维护

| 目录 | 用途 |
| --- | --- |
| [src/](https://github.com/rzx007/Vykor/tree/main/packages/client/src) | 根导出与源码导航 |
| [src/configuration/](https://github.com/rzx007/Vykor/tree/main/packages/client/src/configuration) | 会话运行配置的公共规则 |
| [src/protocol/](https://github.com/rzx007/Vykor/tree/main/packages/client/src/protocol) | 协议与能力检查 |
| [src/resources/](https://github.com/rzx007/Vykor/tree/main/packages/client/src/resources) | 会话、定时任务和其他 daemon 资源 |
| [src/service/](https://github.com/rzx007/Vykor/tree/main/packages/client/src/service) | 显式选择的 Node 本机后台管理 |
| [src/state/](https://github.com/rzx007/Vykor/tree/main/packages/client/src/state) | 快照、事件合并、同步恢复和指定 Run 等待 |
| [src/transport/](https://github.com/rzx007/Vykor/tree/main/packages/client/src/transport) | HTTP 与 SSE 传输 |
| [src/types/](https://github.com/rzx007/Vykor/tree/main/packages/client/src/types) | 生命周期请求、响应、能力描述及同步类型 |
| [scripts/](https://github.com/rzx007/Vykor/tree/main/packages/client/scripts) | 构建、独立安装验证和发布 |

新增代码放入对应职责目录，测试放该目录的 `__test__/`。新增公开 API 同步更新导出、契约和安装包消费者。仓库开发者可运行 `pnpm docs:dev` 预览 API 参考。 [文档项目](https://github.com/rzx007/Vykor/tree/main/apps/client-docs)

```bash
pnpm --filter @rzx/client check-types
pnpm --filter @rzx/client test
pnpm --filter @rzx/client test:pack
pnpm test:client-browser
```

daemon 保存运行状态，客户端根据快照和事件恢复视图。 [事件同步与恢复](https://rzx007.github.io/Vykor/client-sdk/guides/sync-recovery/) · [Daemon Application](https://github.com/rzx007/Vykor/blob/main/docs/daemon-application-architecture.md)

### 补充当前运行

`sessions.admitPrompt` 接受 `delivery: "steer"` 和 `expectedActiveRunId`。SDK 在发起目标明确的请求前验证 `features.steer >= 2`。同一条输入重试仍带原 Input ID 和 Run ID，目标已过期则返回 409。


普通 `client.session` 调用只需会话和消息等业务参数，SDK 自动绑定并补齐后台身份；创建、配置、队列、审批与临时会话遵循同一规则。跨刷新恢复时用 `session.prepare(input)` 保存 SDK 返回的完整记录；临时记录加 `{ temporary: true }`。SDK 沿原记录核对库与临时归属，不把旧请求自动迁到当前连接。详见[会话资源](src/resources/session/README.md)。
