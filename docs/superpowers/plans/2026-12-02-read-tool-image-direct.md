# Read 工具图片直连 daemon 实施计划

> 使用 `subagent-driven-development` 逐任务执行并审查。沿用当前 `codex/desktop-daemon-direct-phase-1` 工作区和未提交的附件迁移，不自动提交或推送。

**目标：** Desktop 与独立 Web 都通过公开 SDK 预览已成功完成的 Read 图片；删除对应 Main 文件读取代理和 IPC。

**状态（2026-12-02）：** 本轮实现与独立复审已完成，审核发现均已修复并复核。最终 Desktop 全套 4277 项通过、3 项跳过，源码构建、公开 SDK、类型、架构与文档检查通过。Windows Chrome 已验收无 Electron 的 Read 与普通会话路径。以下数字及范围保留本轮语境；其后临时会话身份与 Windows PTY 退出修复见[普通会话最终收口](./2026-12-02-ordinary-session-completion.md)。

**架构：** 页面提交会话、消息、片段 ID，daemon 复核普通凭据及 Agent／侧聊归属，从该片段保存的成功 Read 结果取得图片来源，读取并检查图片，返回有界二进制内容。页面不提供读取路径，预览不回落本机文件接口。

**技术栈：** 现有 TypeScript、Hono、公开 SDK、Node 文件句柄和 React 图片查看器，不增加依赖。

**边界：** 本轮不统一临时会话身份、不新增 Web 批注存储或其他页面。Read 结果的 `source.path` 按现有工具契约是 daemon／模型提供方可访问的宿主路径；它可指向工作区图片或已授权附件缓存，不能简单改为客户端工作目录，也不能把附件缓存误拒为工作区外路径。历史路径只沿用现有受管目录映射，不增加任意路径读取接口。

历史成功 Read 同时可能保存在 `tool` 或 `tool_result` 片段中；在读取入口核实两种已有记录，不猜测或重新执行其他记录。

## 任务 1：复用同一图片检查

- [x] 将 `apps/desktop/src/shared/safe-image-preview.ts` 的纯图片规则移至 `packages/domain-contracts/src/attachments/image-preview.ts`，将 renderer 的 `image-viewer/browser-image-layout.ts` 移至同目录的 `image-layout.ts`，同步迁移测试到对应 `__test__/`。
- [x] 保留原有类型、规则及检查行为；同步布局函数命名为 `inspectImagePreviewLayout`。由已有 domain attachments 入口和 Protocol attachments 入口导出，Desktop 使用 `@vykor/protocol`，不增加依赖，不留下原路径转发。
- [x] 更新所有原调用者及 README 引用。保留现有 8192 边长、16777216 累计像素、64 帧和无法核实 AVIF 序列时拒绝预览的规则；本机离线图片的 Sharp 检查不迁到页面。
- [x] 先运行现有规则／布局回归，迁移后运行相同测试、domain/protocol 与 Desktop 类型检查，确认纯迁移不改变结果。

## 任务 2：daemon 与公开 SDK

- [x] 在 `packages/server/src/application/session/transcript/` 增加 Read 图片读取函数及 `__test__/` 回归。入口只接受已由会话查询取得的片段及取消信号；要求成功完成的 Read、非错误结果、有效 file 图片来源和绝对宿主路径。已知图片扩展名须与保存的媒体类型一致；附件 Blob 等无图片扩展名的来源，按保存的媒体类型与实际签名核实，不能只按扩展名拒绝。沿用受管历史路径映射和同一已打开文件对象读取，拒绝非普通文件，最多读取 10 MiB 加一个截断探针；检查签名、尺寸及帧预算。每次异步读取前后检查取消，始终关闭句柄；错误不泄漏底层路径或存储诊断。
- [x] 在现有 session 路由增加 `GET /sessions/:sessionId/messages/:messageId/parts/:partId/image`。沿用 `checkViewTarget`，先核对三项 ID，再读取真实已保存片段；读取前后复核权限与原片段仍指向同一成功 Read 来源。复用 `SessionAccess.streamSignal` 控制请求取消、原凭据撤回及到期。历史路径映射使用 daemon 自己的数据根，避免读取发起后借用另一个库的配置。查询参数只允许已有 Agent 定位字段，不接受 `path`。返回准确图片 Content-Type、Content-Length、`private, no-store` 和 `nosniff`。
- [x] 仅为该 GET 子资源扩展普通读取白名单。将现有 `scopedSessionReads` 能力版本从 2 升至 3，旧普通读取保持原要求；不开放管理入口或新的通用文件权限。
- [x] 在现有 `SessionReadResource` 增加 `messagePartImage({ sessionID, messageID, partID, agent? }, { signal? })`，返回原始 `Response`，使用已有 transport、鉴权、URL 编码和取消。新方法要求能力版本 3，不回退其他接口。更新公开 API 契约、消费示例及 README。
- [x] 先补红灯回归，再验证正确图片、其他项目／其他会话／错误消息与片段、非 Read／失败记录、大小与格式超限、缺失或变化文件、历史路径映射、Agent 归属、取消／撤权／到期和迟到结果。跨 SDK／daemon 回归走真实 HTTP 与存储查询；不模拟被验收的权限判定。

## 任务 3：页面接入与旧入口退役

- [x] `SidebarConnection` 对新方法仅做 SDK 委派，保留原连接取消信号。旧版 daemon 缺少这项能力时只在预览处提示，不因此停用仍支持的会话列表与历史读取。`ReadImagePreview` 使用 `TranscriptAccess` 捕获的连接和当前会话读取信号，按原片段 ID 请求图片；响应按 Content-Type、Content-Length 和实际读取量限制在 10 MiB 内，并复用图片规则检查。
- [x] 缩略图、大图和临时 URL 都绑定原会话视图。切换、重开、A→B→A、事件流重连、连接替换或撤权后释放旧 URL，迟到响应不能进入当前视图。大图关闭或来源失效后释放预览；不得用不带读权的普通 file／memory 来源绕过失效检查。沿用现有图片来源和查看器，不增加全局预览注册器或通用宿主层。
- [x] 缩略图和大图复用现有图片读取缓存，同一范围内不重复下载。单个工具详情折叠或被虚拟列表卸载，不撤回仍有效的大图；读取范围属于原会话视图，不能绑在缩略图组件的挂载状态上。
- [x] 保留成功、等待与可重试错误展示。普通 Web 不再显示“仅 Desktop 可用”，不伪造 `window.desktop`。Desktop 批注和反馈继续遵守原聊天归属，Agent／侧聊不可把图片反馈到无关会话；Web 保持本轮附件阶段的只读图片能力。
- [x] 工具详情根据成功 Read 结果中的图片来源识别可预览内容，覆盖 `attachment://` 和无扩展名图片；等待态仍可沿用已知图片文件名。`info_only`、非图片内容与失败结果不当作成功图片，展示用路径不成为下载授权。
- [x] 删除 Main `read-tool-image-preview.ts` 及旧测试入口、session service 方法、对应 IPC handler／channel、preload 方法和合约；原本历史路径测试迁到 daemon，离线 workspace 浏览和预览部分保留。更新旧测试为真实 SDK 范围，新增回归放在所属 `__test__/`。
- [x] 在现有 `session-sidebar-smoke.mjs` 添加 Read 图片验收模式。准备真实图片和历史 Read 记录，经无 `window.desktop` 的页面展开工具、打开大图、缩放／下载；验证切换会话与 daemon 重启重新授权后旧范围失效、新读取恢复，撤权关闭旧预览。夹具只准备历史和模拟外部依赖，不接管读取或权限判定。

## 收口与通过条件

- [x] 对本阶段增量做独立规格／质量复审，修复明确问题并定向复审；保留上一阶段未提交改动，不混入其他任务。
- [x] 运行受影响回归、公开 SDK 契约与构建、Web 构建、相关类型检查、Desktop 全套一次，以及 `pnpm check:architecture`、`pnpm check:retired-ui`、`pnpm check-docs` 和差异格式检查。构建与全套测试分开运行，避免本机命令争抢导致误判。
- [x] 更新本记录、最终直连方案和模块 README，报告真实结果及平台限制。失败或旧版 daemon 明确提示，普通图片不能静默回落 Main；需要回退时回退本阶段整体改动，不重发有副作用的请求。

## 执行记录

任务 1 已完成并通过独立规格／质量复审。迁移前 31 项通过；迁移后 Domain 27 项、Desktop 52 项通过，Domain／Protocol／Desktop 全部类型检查、退役 UI 与文档检查通过。纯规则逐行一致，布局仅改本地导入与函数命名，7 个静态样本保持原字节。

任务 2 已完成，并在第 1 轮修复后通过独立定向复审。修复前真实 HTTP 可复现父目录改指时返回旧图；修复后按固定数据根复核路径当前文件的设备号、文件编号、大小和时间，变化时返回 404。此前 90 项相关回归通过，修订后 14 项真实 HTTP 与 8 项读取模块回归通过。

任务 3 已通过独立规格／质量审核及两轮定向复审，无未解决项。修复了解码重试复用旧缓存、同时间戳输出摘要变化后旧图未失效，以及部分字段需要补全时旧详情覆盖当前完整图片来源。回归分别从工具详情和真实大图下载入口验证。两轮修复后定向集为 264 项与 216 项，Desktop 与 Server 类型检查通过。架构检查发现的两处应用层 Protocol 导入已改为 Domain 公开入口，架构／公开契约／退役 UI 和文档复验通过。最终 SDK 构建和 247 项 SDK 测试、24 项真实 HTTP 回归通过。

修复前冻结版本的 Desktop 全套为 4252 项通过、3 项跳过。最终冻结代码的全套复验为 4277 项通过、3 项跳过（509 个文件通过、2 个文件跳过），另有 4 项打包与 6 项目录边界测试通过。构建与全套分开运行。

整体审核确认 SDK、daemon 权限和 Agent／侧聊接入符合边界，并修复了图片异步编码后复制／下载未复核原来源，以及真实附件 Read 使用内部 Blob 路径作为名称和草稿文字的问题。定向复核进一步修正保留标签重开时沿用旧核实名、历史元信息明确返回 401 后仍交付字节两个分支。最终独立规格与质量复审无未解决项。

终审修复的 Desktop 定向集为 281 项，Server 附件工具及图片读取为 31 项，真实 HTTP／普通 SDK 贯通为 15 项；补充两处分支后 Desktop 定向集为 287 项，Desktop 三项类型检查与 Server 类型检查通过。SDK 全套 247 项通过，Domain 共享图片规则与布局 27 项通过。最终代码的公开 SDK、Web 与 Electron 源码构建通过；保持既有 OpenUI／zod、文档转换依赖的浏览器外部化及分块体积警告，未为本轮放宽构建检查。

Chrome 使用实际 CLI、daemon、普通凭据及页面操作，未伪造 `window.desktop`。最终产物的 `web-read-images`、`web-attachments`、`web` 三种场景复跑通过：Read 缩略图与大图共享读取、缩放和原字节下载、切换／重开、daemon 重启重授权及撤权；附件上传、丢失回包核对、PDF 隔离；基础列表、历史、生成图、会话文件与双标签页更新。`web-write` 的创建／发送丢失回包、按原请求恢复、排队、停止与普通审批也通过，此后补充改动只涉及图片读取和命名分支。基础 `web` 场景功能断言通过、退出码为 0，但复跑结束后仍出现 Windows `node-pty` 的 `AttachConsole failed` 辅助进程日志。这一段保留该轮历史；退出异常现已在[最终收口](./2026-12-02-ordinary-session-completion.md)修复，Windows 正常清理 stderr 为空，跨平台实机范围仍以各记录为准。

最终 `pnpm check:architecture` 通过，含消费者编译、78 项边界检查、4 项公开 API 检查、架构扫描、clean-slate 与退役 UI 检查，无策略例外。`pnpm check-docs` 的文档策略与路径检查、`git diff --check` 通过。当前分支保持 `codex/desktop-daemon-direct-phase-1`，保留前轮附件改动及本轮改动，未提交或推送。

## 验收范围与回退

- 本机为 Windows，验收覆盖源码构建、Chrome 中不带 `window.desktop` 的普通页面和实际组件回归；未执行安装包及 macOS／Linux／WSL 实机验收。
- 图片保留 10 MiB、8192 边长、16777216 累计像素、64 帧预算，无法核实的 AVIF 序列拒绝预览。Read 只保存路径、类型及可选长度的旧结果，无法证明请求前发生的同长度文件替换；本次读取期间核对句柄与当前路径。历史附件命名额外核对实际字节摘要，证据不足时采用中性名。
- 默认回退是停用不支持的 Read 预览，保留获准的会话历史、附件能力和本机离线 workspace。SDK／daemon 配套变更需要一起评估；不能静默换回使用实例凭据的 Main 文件代理。新增名称元信息无需重写旧记录，也不需要重发有副作用的请求。
- 本轮未新增 Web 批注存储，也未更改由 daemon 定义、授权和派发原生能力、具体宿主执行的边界。临时会话身份统一的后续实现及验收见[普通会话最终收口](./2026-12-02-ordinary-session-completion.md)。
