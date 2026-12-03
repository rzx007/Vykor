# 普通会话直连 daemon · 阶段三实施记录

基线是 `dae994e66`，包含阶段二的读取权限和恢复修订。

## 3A 发送和核对

Web 和 Desktop 通过 [页面共用的发送函数](../../../apps/desktop/src/renderer/src/stores/desktop-session/ordinary-prompt.ts) 调用 `client.session.prompt`。发送前保存库、会话、输入 ID 和原内容。Desktop 用现有的草稿恢复文件，Web 按库、会话和请求分键保存到浏览器本地存储。凭据只在当前连接内存里使用。普通文本采用现有的 `items` 文本条目。Desktop 的附件、技能和插件上下文、交互界面及已启用的电脑控制继续使用既有入口。

daemon 在输入事务里保存独立受理回执。相同 ID 的重试核对原内容，不会重复执行。历史编辑可以移除输入，但保留受理事实。`not_admitted` 表示同库没有这类受理记录，页面可用原请求重试。`unknown`、核对失败及库身份变化均保留恢复记录。订阅负责展示排队、执行和工具结果。

## 3B 创建和工作区

页面保存稳定会话 ID。后台只接收项目 ID、工作位置和可选模型，先保存目录计划，再按计划准备项目根、Git 工作树或后台配置的受管项目外目录。允许项目外读取的旧凭据需要额外的创建授权。项目子目录的授权不能用于检出整个 Git 仓库。工作树的设置从原项目读取，文件从实际工作树读取。Windows 的 WSL 通过发行版中的 Git 创建、核对工作树，并继续使用受支持的 Windows 挂载路径。

创建恢复通过 `reconcileCreation` 查询已有记录。准备过的目录和 Git 工作树可以继续同一个请求。已创建的会话直接返回原会话。Desktop 通过新对话页的「核对原创建请求」接回原会话，随后按原输入 ID 核对首条消息。Web 在创建成功后打开会话，让用户单独提交消息。现有 Desktop 工作树设置页从已绑定的会话取得后台创建的工作树登记，复用原检查和清理流程。

创建计划同时固定来自后台设置的审批和工作模式，项目的计划模式不会在新会话中变成执行模式。项目外受管根变化后，未完成的旧计划在核对和继续创建时均停止，保留原请求。Git 初次准备前记录已核实的起点并确认同名分支不存在；只建出分支的失败可以继续原请求，分支被移动时停止，不删除用户内容。旧未完成计划缺少这些核验信息时保留待核对，不猜测原设置或接管已有分支。

## 3C 队列、停止和审批

会话 SDK 复用队列和停止方法。取消指定待处理输入和运行，插入或补充时带活动运行 ID，停止时带待停止的运行 ID。审批核对持久权限请求和实际运行，只允许本次同意或拒绝。重复回复同一决定只返回已记结果。浏览器、电脑、全局 MCP 配置和插件安装使用相应的可信宿主或管理入口。

普通会话限制在子 Run 绑定时从已核实的父 Run 继承，后续及更深层子运行复用同一派发检查，不能通过委派取得管理或原生工具权限。

## 启动和复现

按[阶段一启动说明](2026-12-01-desktop-daemon-direct-phase-1.md#从仓库启动)启动注册 daemon 和 Web。CLI 把项目 ID 放进 `--project`，把页面来源放进 `--origin`，然后按需要加 `--prompt --create --controls`。只读凭据仍可连接浏览和编辑本地草稿。允许项目外创建时额外加 `--outside-project`。开发版 Desktop 使用 `pnpm --filter @vykor/desktop dev`，Main 只把普通凭据交给可信顶层页面。

Web 新建请求需要支持 Web Locks 的现代浏览器，并通过 HTTPS 或 localhost 打开。浏览器锁只协调同来源页面读取和保存请求记录，HTTP 在锁外执行。两个已打开页面提交同一个未核实草稿时，复用持久化的原 ID 并先核对；不同草稿保留各自请求。切换会话后晚到的创建结果只更新列表，不改变当前选择。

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

回退后先核对创建和受理事实；已成功的请求无需写权限即可接回。只有核对确认尚未创建或受理、确需真实写入时，才检查当前库及对应写权限。权限不足保留原记录。回归覆盖普通子运行派发、真实 HTTP 创建与 Git 中断、Web 跨页恢复和导航、Desktop 仅保留核对权限时接回会话。

本轮修订复验：Server 相关 21 个文件、320 项测试，Desktop 相关 45 个文件、449 项测试全部通过。Server 类型检查、Desktop Main 和页面类型检查、Web 构建、`check-docs`、`check:retired-ui` 通过。真实 Chrome 的 `web-write` 再次通过后台重启、丢弃创建和发送回包、原请求恢复、排队、停止及普通审批。独立复审后补测了重复选中当前会话及跨页删除已完成记录的情况；读取本机记录先取键列表快照，避免漏读其他待核对请求。Git 设置旧测试夹具补齐真实会话记录字段，继续验证脏目录与未合并提交的清理保护。
