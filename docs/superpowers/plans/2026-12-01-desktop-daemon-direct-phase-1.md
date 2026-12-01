# 普通会话直连 daemon · 阶段一实施记录

起始提交为 `ca976ab0612314ba41b79adba4be9bdce99da2b2`，检出 `main` 时工作区干净。实现分支为 `codex/desktop-daemon-direct-phase-1`。[迁移设计](../specs/2026-11-30-desktop-daemon-direct-connection.md)

## 实施步骤

1. 在 daemon 为会话列表、搜索和项目分组签发有项目范围和有效期的凭据。查询在排序、截取和扫描正文前筛选权限。
2. Web 和 Desktop 共用 SDK 查询。从旧 Desktop 首屏拆出会话、项目、本机信息、运行配置和草稿恢复。
3. 核对浏览器和 Electron 的正式入口，验证许可范围、预检、断线和迟到结果。

## 从仓库启动

在 PowerShell 中从仓库根启动已注册的本机 daemon。它使用当前选定的用户数据根。若该根已有 daemon，按原生命周期停止它或使用另一份已准备的数据根。

```powershell
node --import ./apps/cli/node_modules/tsx/dist/loader.mjs apps/cli/src/index.ts serve --register --host 127.0.0.1 --port 4310 --allow-origin http://127.0.0.1:4311
```

在另一个终端启动 Web。稳定来源为 `http://127.0.0.1:4311`，页面中的 daemon 地址为 `http://127.0.0.1:4310`。

```powershell
pnpm --filter @rzx/client build
pnpm --filter @vykor/desktop web:build
pnpm --filter @vykor/desktop web:start
```

在可信终端查看项目 ID，再申领凭据。把 `PROJECT_ID` 换成获准项目的 ID。PowerShell 把回执保存在变量里，复制短期凭据到浏览器密码框。刷新页面后需重新输入有效凭据。

```powershell
$vykorCli = @('--import', './apps/cli/node_modules/tsx/dist/loader.mjs', 'apps/cli/src/index.ts')
node @vykorCli daemon session-access projects
$grant = node @vykorCli daemon session-access issue --project PROJECT_ID --origin http://127.0.0.1:4311 --ttl-seconds 900 | ConvertFrom-Json
Set-Clipboard -Value $grant.token
# 用完后按签发回执的 ID 撤销
node @vykorCli daemon session-access revoke $grant.id
Remove-Variable grant
```

Web 使用不同的 daemon 端口或 HTTPS 来源时，把精确来源以逗号分隔设置在 Web 服务器的 `VYKOR_WEB_DAEMONS`。每个 daemon 同时允许该 Web 页来源。签发时指定 `--origin` 会把凭据限制在这个页面来源。浏览器对非本机 daemon 地址要求 HTTPS。

开发版 Desktop 使用 `pnpm --filter @vykor/desktop dev`，Main 核对实际加载的开发入口。安装版使用 `vykor-desktop://app/index.html`。启动 Desktop 前可设置 `VYKOR_DESKTOP_SESSION_PROJECTS` 为逗号分隔的项目 ID，限制这次启动的侧栏。未设置该变量时，Desktop 默认授权所有已登记项目和历史无项目会话。daemon 每次读取当前登记范围，同一张有效凭据可读取新登记的项目。Desktop 或 CLI 显式指定项目 ID 时，授权固定在这些项目。侧栏的「重新授权会话列表」可在凭据过期后重新取得授权。

## 调用链

- Web 在页面内存创建 `VykorClient`。Desktop Main 先校验实际窗口、顶层文档及入口地址，再向已核实的本机 daemon 申领同类凭据。顶层导航或连接失效触发撤销，迟到的申领结果也会撤销。
- 两个页面调用 `client.session.list({ includeArchived: true, limit: 400 }, { signal })`、`client.session.projects({ signal })` 和 `client.session.search({ query, limit: 30 }, { signal })`。原 `client.sessions` 保留。地址或凭据改变时，页面取消旧查询，回写前再次核对连接。[共享查询](../../../apps/desktop/src/renderer/src/stores/desktop-session/sidebar-query.ts)
- SDK 先探测协议和 `scopedSessionReads` 能力。daemon 逐次核对令牌、方法、路由、项目和有效期。凭据摘要保存在 daemon 内存，重启后须重新授权。匿名健康与能力探测继续可用。[授权](../../../packages/server/src/http/control/session-access.ts) · [HTTP 接线](../../../packages/server/src/http/server.ts)
- 新版 daemon 用只返回 204 的凭据核对入口确认本机实例。Desktop 首屏恰好发送一次会话列表请求。手工指定的实例凭据需避开 daemon 保留的普通凭据格式 `vks1_` 加 64 位小写十六进制字符。
- Web 响应头限制可连接的精确 daemon 来源。Desktop 页面策略仅开放本机连接，Main 再按当前核实的 daemon 地址收窄。浏览器预检会携带鉴权与协议头的名称。插件、预览与安装页各有独立来源，`null` 来源不能通过预检。
- Desktop 的本机信息在连接前提供目录根。模型与运行默认值走独立 Main 请求。安装版把旧文件页面的业务存储复制到新来源，从原有入口校验和导入。旧来源数据保留，持久业务文件可离线读取。首次离线启动会保留旧来源，daemon 恢复后重试导入。已有导入收据时可直接读取本机记录。[本机启动](../../../apps/desktop/src/renderer/src/stores/desktop-session/bootstrap-actions.ts) · [来源导入](../../../apps/desktop/src/main/features/business-data/legacy-renderer-storage.ts)
- 原主会话绑定、更新通知和全局插件目录监听继续工作。侧栏选择器只显示限权查询已核实的 ID。[状态筛选](../../../apps/desktop/src/renderer/src/stores/desktop-session/selectors.ts)

## 回退与后续

阶段一的列表和搜索只有直连入口。鉴权、握手或请求失败时，侧栏和搜索显示原因，Desktop 的本机目录和文件预览继续通过 Main 使用。恢复后台后，Web 输入有效凭据，Desktop 从侧栏重新授权。

独立 Web 的会话文件预览、实时订阅、消息发送、审批和原生宿主迁移留到后续阶段。Desktop 的既有入口继续服务这些功能。普通列表独立于插件目录和管理资源。

## 复验命令

Windows 的真实入口验收脚本为 [session-sidebar-smoke.mjs](../../../apps/desktop/scripts/session-sidebar-smoke.mjs)。它在临时配置与数据库中建立 A、B 项目，授权 A，使用真实 CLI、daemon、Chrome、Electron 和 preload。先构建 Web 和 Desktop，再从仓库根逐条运行。开发模式使用已有的 Main 和 preload 构建，页面仍由 Electron Vite 开发服务器提供。

```powershell
pnpm --filter @rzx/client build
pnpm --filter @vykor/desktop web:build
pnpm --filter @vykor/desktop exec electron-vite build
pnpm --filter @vykor/desktop exec electron-builder --dir --win --x64 --config.directories.output=dist/sidebar-direct-smoke
node apps/desktop/scripts/session-sidebar-smoke.mjs web
node apps/desktop/scripts/session-sidebar-smoke.mjs dev
node apps/desktop/scripts/session-sidebar-smoke.mjs dev-projects
node apps/desktop/scripts/session-sidebar-smoke.mjs packaged
node apps/desktop/scripts/session-sidebar-smoke.mjs offline
```

## 验收结果

- 通过普通 Chrome 的 Web 启动、CLI 项目查询及凭据签发。只授权 A 时，即使 B 有 401 条较新会话，页面也只显示 A 的活动、归档和搜索结果。确认首次只发一次列表请求。真实预检携带鉴权和协议版本头，刷新清除凭据，CLI 撤销后页面显示拒绝原因。
- 通过 Electron Vite 开发入口 `http://localhost:5173/#/` 和 Windows x64 安装构建入口 `vykor-desktop://app/index.html#/`。两者都用正式 preload 申领凭据并直接查询，首屏各只发一次列表请求。安装构建从旧 `file:` 存储恢复草稿和待核对提交，也从 daemon 不可达的冷启动读取了本机目录、文件树与文本预览。
- HTTP 与 Desktop 自动化回归覆盖匿名、错令牌、过期、撤权、操作不在许可范围、子 frame 和隔离来源的调用者校验，以及切换 daemon 或凭据后迟到的列表、搜索和申领结果。回归还覆盖旧协议、项目隐藏、内存会话过滤以及草稿导入与自动保存的顺序。
- 完整 Windows 安装与升级、macOS 和 Linux 安装产物，以及系统目录选择对话框的手动点选尚待验收。离线脚本从正式 preload 读取已选路径，并验证本机文件结果。

## 自查修复复验

本轮从 `6e1bbaf85` 开始，沿用阶段一分支。

- Windows x64 解包构建从旧 `file:` 页面存储带入草稿和待核对提交。daemon 离线时，本机目录、文件树和文本预览仍可用，磁盘上没有写入空草稿记录。Desktop 重新连上 daemon 后，草稿及原提交 ID 导入本机恢复文件。另用真实恢复文件验证了旧版本已写空文件的修复，以及有导入收据时离线读取已有记录。
- 开发版 Desktop 用默认凭据打开侧栏后，从正式 preload 登记项目。daemon 创建会话后，已有活动入口触发限权 SDK 刷新，原凭据读到该项目和会话。登记前通过 CLI 签发的 A 凭据在登记后仍只列出 A 的活动、归档和项目。HTTP 回归验证了同一 A 凭据的正文搜索也没有新项目结果。
- Desktop 启动测试延迟模型和默认值的回包，通过补读到的会话新建事件触发侧栏刷新。验证第二次 SDK 列表请求发生后，首屏的模型配置仍会写入。
- 普通 Chrome 以真实 CLI 凭据连接，查询 A 的 400 条侧栏记录后，搜索更早会话的正文，点击结果可以打开该会话摘要。
- Desktop 相关回归通过 631 项，Server 全量通过 2623 项并按配置跳过 1 项。Desktop、Server 和 Protocol 类型检查，以及 `pnpm check:client-api`、`pnpm check:retired-ui` 和 `pnpm check-docs` 均通过。Desktop 首次全量运行发现旧测试夹具和一次本机临时调试用例失败。仓库内失败用例更新后复跑通过，本轮未重跑 Desktop 全量。

## 审核修复

从 `275e0a790` 继续修复两项审核发现。打开会话与恢复磁盘记录并发时，待发送项按输入 ID 并入当前运行状态，再用当前会话快照核对已受理及已完成输入。当前发送的状态和较新的草稿继续保留。同一数据根内分类失败后重试，也不会重新带回已核实完成的输入；切换数据根后重新建立恢复记录。

旧文件来源的复制名单补入 `vykor.desktop.activity.v1`，复制标记改为 v2。已有 v1 标记的配置会补读遗漏的活动游标，当前来源已有值继续保留。主窗口开始初始化时，在首批活动前读取迁移后的游标；已经收到实时活动时使用当前状态。

恢复回归从生产 `initialize`、`openSession`、`sendMessage` 和保存入口验证原输入身份、确认状态及磁盘结果，另测旧数据分类失败后重试。安装构建验收准备旧文件来源和已有 v1 标记的新来源，检查活动游标被带入且当前来源的侧栏偏好得到保留。[恢复回归](../../../apps/desktop/src/renderer/src/stores/desktop-session/__test__/business-data-hydration.test.ts) · [旧来源读取回归](../../../apps/desktop/src/main/features/business-data/__test__/legacy-renderer-storage.test.ts) · [安装构建验收](../../../apps/desktop/scripts/session-sidebar-smoke.mjs)

本次相关 50 个测试文件共 445 项通过，Desktop 三项类型检查、公开 SDK 接口检查、旧 UI 引用检查和文档检查通过。重新构建的 Windows x64 解包产物通过 `packaged` 和 `offline` 两条验收。独立复审发现的分类失败重试问题已补回归并修复，复审后未发现剩余实质问题。

## Desktop 全量复验

本轮在独立 Windows 工作树检出 `275e0a790`，按锁文件安装依赖并执行 `pnpm --filter @vykor/desktop build:deps`，随后运行 `pnpm --filter @vykor/desktop test`。

首轮中，上次失败的路由事件、关闭时保存草稿、窗口来源策略和目录覆盖测试均已通过。余下两项失败来自同一数据根启动测试。Electron 测试替身缺少阶段一的来源注册接口，启动在判断数据库是否已迁移前中断。补齐替身后，测试先验证 `vykor-desktop` 注册，再分别核对正式启动和进入本机维护的条件。[数据根启动回归](../../../apps/desktop/src/main/__test__/data-root-receipt-startup.test.ts)

在 `275e0a790` 应用这项测试修复后复跑完整命令。Vitest 通过 510 个文件、4347 项用例，跳过 2 个文件、3 项用例。迁移产物的 4 项测试、更新打包检查和工作区边界的 6 项测试全部通过，命令退出码为 0。Desktop 主进程类型检查通过。当前阶段一分支的两个启动测试文件也单独复跑通过，共 3 项。
