# 普通会话直连 daemon · 阶段二实施记录

从 `codex/desktop-daemon-direct-phase-1` 的 `cfe644d02` 开始，工作区干净。[迁移设计](../specs/2026-11-30-desktop-daemon-direct-connection.md) · [启动与签发凭据](./2026-12-01-desktop-daemon-direct-phase-1.md#从仓库启动)

## 2A 会话文件

Web 选中会话后打开「会话文件」。Desktop 会话内在工具面板打开文件，默认从 daemon 读取。列表和文本由 `client.file` 转调原 `client.files`。daemon 用阶段一的项目规则核对目标，按会话实际执行目录处理路径和读取限制，回复前再次检查授权。

文件树逐层加载，标签只属于当前连接和会话。预览用纯文本显示，保留读取错误和截断提示。本机浏览、编辑、文档渲染和系统打开继续使用 Desktop 的本机文件工具。会话文件不可用时，可由用户从面板选择「本机浏览」。

## 2B 会话读取

主页面取用当前连接和会话 ID，调用 `client.session.subscribe({ sessionID, signal })`。SDK 先核对库身份，使用只读快照作为起点，再接收该会话的事件。页面复用聊天记录和消息部件，合并连续文字刷新。输入受理、审批、断线和完成状态直接传给界面。关闭标签、切换会话或撤销授权会停止对应观察。

daemon 鉴权后返回数据库文件身份的摘要。正常重启对应同一文件。同地址改用另一库时身份会变化。在文件系统无法提供稳定文件身份的情况下，每次重启采用新的身份。凭据在签发它的 daemon 中有效。SDK 恢复时重新校验，页面切换凭据后新建客户端。Web 清空旧选择，Desktop 同库恢复当前会话，换库要求重新选择会话。

外部重启会清除先前已批准的桌面页面来源。这种情况下浏览器可能只看到网络错误。重连期间 Main 调用已有鉴权探针核实原实例，收到 401 后让页面停止使用旧凭据。用户点击重新授权时 Main 重新查找本机 daemon，再签发同范围的普通凭据。

Desktop 把 SDK 视图和既有草稿恢复交给同一个会话 store。普通聊天正文和工作流刷新信号都来自 SDK。Main 核实顶层窗口，等待限权快照确认后再提供浏览器、电脑、扩展和工作流所用的绑定。Main 用当前原生连接核对扩展绑定，普通会话的详情仍以该窗口的限权凭据读取。辅助会话和窗口创建的临时会话继续使用 Main 的更新与投递确认。发送、审批、本机文件及宿主能力的原有入口继续使用。插件目录独立接收 Main 的全局变更通知，插件页面由宿主按挂载授权筛选字段。

## 启动与复现

1. 按[阶段一启动说明](./2026-12-01-desktop-daemon-direct-phase-1.md#从仓库启动)启动 daemon 和 Web，分别监听 `127.0.0.1:4310` 和 `127.0.0.1:4311`。从可信终端签发带项目范围和 Web 来源的普通凭据。
2. 在两个浏览器标签页输入凭据，选中同一项目中的真实会话。确认已有历史记录，并从「会话文件」展开目录、打开文本。Desktop 开发版同样可打开该会话，在工具面板使用「会话文件」。
3. 在与 daemon 共用用户数据根的终端运行 `node @vykorCli --tui`。在 TUI 输入 `/sessions open SESSION_ID`，把 `SESSION_ID` 换成当前会话 ID，随后输入提示词。页面应看到中途文字及最终回复。单独关闭一个浏览器标签，再发送一轮，剩下的观察者仍收到回复。
4. 用阶段一的 CLI 命令撤销正在使用的普通凭据。已建立的事件流应关闭，页面提示重新授权。用新凭据连接同一库时，从新快照恢复历史。

## 验证

```powershell
pnpm --filter @rzx/client build
pnpm --filter @vykor/frontend build
pnpm --filter @vykor/desktop web:build
pnpm --filter @vykor/desktop exec electron-vite build
node apps/desktop/scripts/session-sidebar-smoke.mjs web
node apps/desktop/scripts/session-sidebar-smoke.mjs dev
node apps/desktop/scripts/test-desktop-extensions-electron.mjs --session-only
pnpm --filter @rzx/client test
pnpm --filter @rzx/client check-types
pnpm --filter @vykor/server check-types
pnpm --filter @vykor/server exec vitest run src/http/__test__/session-access.test.ts src/http/__test__/session-observation.integration.test.ts src/http/routes/__test__/session-files.test.ts src/application/files/__test__/session-file-service.test.ts
pnpm --filter @vykor/desktop exec vitest run src/renderer/src/stores/desktop-session src/main/features/session src/main/features/desktop-extensions src/main/features/business-data src/renderer/src/components/desktop/tools/files src/renderer/src/components/desktop/layout/main-layout/utility-panel src/renderer/src/components/desktop/conversation-page
pnpm --filter @vykor/desktop typecheck
pnpm check:client-api
pnpm check:retired-ui
pnpm check-docs
```

Web 和 Desktop 的 smoke 使用隔离数据库、真实 CLI 与 daemon、本机确定性模型，以及实际打开页面的 Chrome 或 Electron。脚本用 CLI 切换到已存在的会话并发消息，等待页面看到中途增量后才放行长回复。Chrome 双标签通过。关闭一个后另一标签继续收到回复。Electron 开发版验证了会话文件、CLI 实时回复，以及 daemon 外部重启后重新授权并恢复同库历史。Windows x64 解包产物通过 `packaged`、`offline`，包括旧草稿、未读状态和本机文件。Windows 上的终端测试依赖 `node-pty`，清理时可能输出 `AttachConsole failed`，以脚本退出码判断结果。

SDK 238 项、Server 相关 62 项和 Desktop 相关 2,020 项测试通过。外部重启修复后复跑授权和输入恢复专项，27 项通过。上列类型与契约检查均通过。仓库测试覆盖跨项目拒读、权限过期、撤销已打开的流、同地址换库、安全文件读取、重连与重复事件、快速切换和阶段一输入恢复。设置 `VYKOR_TEST_WSL=1` 后运行下列测试，可在支持的 Windows WSL 环境核对真实 Git 工作树。已在本机和 Debian WSL（GNU coreutils 9.7）运行通过。

```powershell
$env:VYKOR_TEST_WSL = "1"
pnpm --filter @vykor/desktop exec vitest run src/main/features/session/session-service.lifecycle.test.ts -t "real Desktop Git worktree"
Remove-Item Env:VYKOR_TEST_WSL
```

手工安装升级和样式验收未执行，macOS 和 Linux 安装产物未运行。

### 审查修订回归

Desktop 新增从 `sessionOpen` 到扩展读取的接线测试。测试延迟首个限权快照，确认原生绑定在快照返回后才可用，工作流查询会等待正在打开的同一会话，初始电脑审批可以立即识别。普通会话的实时快照到达 Main 的原生观察者，主窗口聊天只接收 SDK 更新。续签会取消旧的工具详情读取。页面回归还验证了工作流事件、断流后的新快照以及文本增量与审批交错。

本轮相关 Desktop 936 项和 Server 109 项测试通过。SDK、Desktop、Server 类型检查及三个仓库检查通过。本机与 Debian WSL 的 Git 工作树测试通过。Web smoke 新增页面完成状态检查，两个标签都显示首条助手回复的终态，关闭一个后，剩余标签显示第二条回复及其终态。Desktop 开发版 smoke 通过文件预览、CLI 回复和 daemon 外部重启后的重新授权。Electron 扩展会话验收通过，覆盖真实插件工具详情、切换会话时的迟到回包、草稿确认和插件撤权。

## 回退与限制

会话文件读取失败时面板显示原因。Desktop 可显式选择「本机浏览」继续离线操作。要停用 2B 观察，关闭 Web 标签或离开 Desktop 中的会话。凭据或 daemon 版本无法满足限权读取时，页面暂停聊天读取并显示原因。重新授权或升级后从新快照进入，已经受理的执行继续由 daemon 管理。

独立 Web 提供只读聊天、文本文件和消息详情。发送、处理审批、原生终端、附件预览以及完整插件宿主仍由现有支持这些能力的入口提供。文件正文和目录受[现有环境支持范围](../../client-sdk.md#会话工作区文件只读)约束。

普通凭据读取获准项目中的顶层持久会话和用户创建的持久分支。daemon 核对分支的 `fork.sourceSessionId` 与 `parentId` 一致，并排除子 Agent 标记和临时会话，再沿用项目授权。Desktop 与 daemon 共用目标类型判定，分支正文、文件和事件仍走限权 SDK，没有新增管理连接回退。默认列表沿用隐藏父子记录的规则，已知分支 ID 可以直接打开。

### 第二次审核修订

- 事件权限在存储分页前和实时入队前共用严格会话判定，普通凭据不再收到其他项目的定时任务回复或插件全局通知。已建立的订阅收到自身删除通知时，响应只包含当前会话 ID，SDK 以 404 结束观察，页面清除旧视图。发生积压或断线时，允许先结束流，再由新快照的拒读核实不可用。管理和原生连接继续使用已有全局事件语义。
- 用户分支按真实 daemon 分叉记录识别，避免与子 Agent 一起拒读。回归通过生产分叉 HTTP 入口创建分支，再核对普通凭据的快照、文件和事件权限，以及 renderer 的原有分叉动作仍使用 SDK 视图。
- Web 的“刷新列表”成功后重新建立当前会话观察，取消旧读取和事件流并清除旧错误。同一地址及凭据继续复用 SDK 连接，没有增加自动重试循环。

新增专项分别位于 `packages/server/src/http/__test__/session-event-access.test.ts`、`packages/server/src/http/__test__/session-fork-access.test.ts`、`apps/desktop/src/renderer/src/components/desktop/shell/__test__/web-session-shell.test.tsx` 和 `apps/desktop/src/renderer/src/stores/desktop-session/__test__/direct-session-workflows.test.ts`。

本次修订先确认新增用例失败，再验证修复。SDK 完整 239 项、Desktop 会话相关 619 项和追加的 Web 删除回归、Server 相关 68 项、会话存储 61 项通过。最终联动调整后另跑 Desktop/Web 17 项及 Server 授权 7 项，均通过。SDK 构建、Client/Desktop/Server/Services/Protocol 类型检查、`check:client-api`、`check:retired-ui`、`check-docs` 通过；独立复审复跑 18 项，未发现剩余实质问题。本次没有重跑安装产物或 Electron 打包验收。
