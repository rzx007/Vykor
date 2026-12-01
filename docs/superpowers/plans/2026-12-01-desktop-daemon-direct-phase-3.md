# 普通会话直连 daemon · 阶段三实施记录

基线是 `dae994e66`，包含阶段二的读取权限和恢复修订。

## 3A 发送和核对

Web 和 Desktop 通过 [页面共用的发送函数](../../../apps/desktop/src/renderer/src/stores/desktop-session/ordinary-prompt.ts) 调用 `client.session.prompt`。发送前保存库、会话、输入 ID 和原内容。Desktop 用现有的草稿恢复文件，Web 按库、会话和请求分键保存到浏览器本地存储。凭据只在当前连接内存里使用。普通文本采用现有的 `items` 文本条目。Desktop 的附件、技能和插件上下文、交互界面及已启用的电脑控制继续使用既有入口。

daemon 在输入事务里保存独立受理回执。相同 ID 的重试核对原内容，不会重复执行。历史编辑可以移除输入，但保留受理事实。`not_admitted` 表示同库没有这类受理记录，页面可用原请求重试。`unknown`、核对失败及库身份变化均保留恢复记录。订阅负责展示排队、执行和工具结果。

## 3B 创建和工作区

页面保存稳定会话 ID。后台只接收项目 ID、工作位置和可选模型，先保存目录计划，再按计划准备项目根、Git 工作树或后台配置的受管项目外目录。允许项目外读取的旧凭据需要额外的创建授权。项目子目录的授权不能用于检出整个 Git 仓库。工作树的设置从原项目读取，文件从实际工作树读取。Windows 的 WSL 通过发行版中的 Git 创建、核对工作树，并继续使用受支持的 Windows 挂载路径。

创建恢复通过 `reconcileCreation` 查询已有记录。准备过的目录和 Git 工作树可以继续同一个请求。已创建的会话直接返回原会话。Desktop 通过新对话页的「核对原创建请求」接回原会话，随后按原输入 ID 核对首条消息。Web 在创建成功后打开会话，让用户单独提交消息。现有 Desktop 工作树设置页从已绑定的会话取得后台创建的工作树登记，复用原检查和清理流程。

## 3C 队列、停止和审批

会话 SDK 复用队列和停止方法。取消指定待处理输入和运行，插入或补充时带活动运行 ID，停止时带待停止的运行 ID。审批核对持久权限请求和实际运行，只允许本次同意或拒绝。重复回复同一决定只返回已记结果。浏览器、电脑、全局 MCP 配置和插件安装使用相应的可信宿主或管理入口。

## 启动和复现

按[阶段一启动说明](2026-12-01-desktop-daemon-direct-phase-1.md#从仓库启动)启动注册 daemon 和 Web。CLI 把项目 ID 放进 `--project`，把页面来源放进 `--origin`，然后按需要加 `--prompt --create --controls`。只读凭据仍可连接浏览和编辑本地草稿。允许项目外创建时额外加 `--outside-project`。开发版 Desktop 使用 `pnpm --filter @vykor/desktop dev`，Main 只把普通凭据交给可信顶层页面。

```powershell
pnpm --filter @rzx/client build
pnpm --filter @vykor/desktop web:build
node apps/desktop/scripts/session-sidebar-smoke.mjs web-write
```

`web-write` 启动项目的 Web 页面、真实 daemon 和确定性模型服务。它分别模拟本机存储满和丢弃成功回包，刷新浏览器并重启后台，检查原请求和编辑后的草稿。随后在运行中切换会话，再从页面排队、取消、停止和批准一次文件写入。最后通过现有历史编辑入口移除输入，并核对原受理回执。

可运行 SDK 示例在 [ordinary-session.ts](../../../apps/client-docs/examples/node/ordinary-session.ts)。为脚本签发普通凭据时省略浏览器来源。设置 `VYKOR_BASE_URL`、`VYKOR_TOKEN` 和 `VYKOR_PROJECT_ID`，然后使用同一个文件路径重跑。示例将 ID 和文本写入该文件，并通过会话订阅读取指定运行。

```powershell
node --import ./apps/cli/node_modules/tsx/dist/loader.mjs apps/client-docs/examples/node/ordinary-session.ts "$env:TEMP/vykor-ordinary-request.json"
```

## 验证和回退

- `web-write` 在 Chrome 中完成。模型响应和回包丢失由夹具控制。创建、受理、排队、停止、审批和文件写入经过生产入口。
- `ordinary-prompt.test.ts` 通过真实 HTTP 路由验证并发、重启、同 ID 冲突、项目外授权和审批目标，并覆盖等待工作区设置及读取审批请求体时撤权的情况。Windows 可设置 `VYKOR_TEST_WSL_WORKTREES=1` 加跑 WSL 工作树中断恢复。审批权限边界测试准备了运行记录，完整审批派发由浏览器用例验证。
- 阶段一、二的 SDK 状态读取、事件隔离、分支和草稿恢复继续使用原回归。原生和插件发送、临时会话、附件和历史编辑保留原有入口，全量宿主迁移留到下一阶段。
- Desktop 会话、扩展草稿确认及集成回归已运行。集成套件中的九项真实 Windows 电脑控制用例按现有设置跳过，安装包的完整手工验收留待单独执行。

可以在 daemon 设置 `VYKOR_DISABLE_ORDINARY_SESSION_BATCHES` 后重启，值为逗号分隔的 `3A`、`3B`、`3C`。受影响的操作从能力清单消失，已有读取、草稿和核对入口保留。重启后重新签发凭据。待核对请求继续使用原库和原 ID。在没有等价权限的旧入口时，Desktop 显示当前普通操作不可用。
