# Desktop 会话 Store：目录职责与运行规则

本目录把 Desktop renderer（桌面端渲染进程）中的会话状态和动作拆开，但仍只创建一个 Zustand store。这样切换会话、IPC 返回和 SSE 更新可以在一次状态写入中对账，又不会让会话 A 的请求把会话 B 的加载状态或错误清掉。

## 目录边界

普通会话观察与 daemon 共用 `isOrdinarySessionReadTarget` 区分用户分支和子 Agent。用户创建的持久分支仍通过限权 SDK 读取，打开失败不会改用管理连接。临时及辅助会话继续沿用已有 Main 入口。

这里负责页面启动、会话选择、SDK 会话视图、本地待确认操作和草稿。主页面从 `sidebar-query.ts` 持有的限权连接读取，`session-observation.ts` 合并连续文本刷新，`store.ts` 在切换会话或凭据时取消旧观察。SDK 返回新快照或工作流事件时，页面刷新工作流面板。本机临时会话继续接收 Main 的更新。写入和原生能力通过 preload（向页面提供桌面方法的脚本）调用 Main。

这里不负责：

- 不实现 daemon 的会话、排队、幂等 ID 或 cursor 语义；
- 不改 Electron main process 的 IPC 协议；
- 不保存完整消息副本。完整 transcript 只来自当前 `sessionView` 的权威快照。

组件从本目录入口导入 `useDesktopSessionStore`；业务代码也保持在本目录。

系统弹窗选中的目录先保存为本机选择，供文件面板立即读取。普通消息和 `/goal` 创建会话前共用 `helpers.ts` 的项目识别入口，用该路径请求 daemon，把返回的项目记录加入 `projects`，再用项目 ID 创建会话。会话中的文件按会话 ID 和相对路径交给 SDK。本机浏览继续用原文件工具。

新会话的 `newSessionModes` 记录输入框里明确选过的模式，也记录从已有会话发起新会话时沿用的模式。创建普通会话和 `/goal` 时，Electron Main 用全局审批和项目工作模式填入未指定的值。会话创建后，页面从会话快照读取实际模式。

浏览器保存成功的批注进入 `composerDraftsByScope[scope].browserAnnotations`，和正文、附件共用 `new-conversation` 或 `session:<id>` 范围。输入框可修改意见、删除单条或清空待发送批注；这些操作只改变当前草稿包。批注随草稿迁移，并由 `composer-recovery.ts` 在本机校验、保存和恢复；只有批注、没有正文或附件的草稿也会保留。

普通发送与新会话首条消息使用当前草稿的批注包，调用 `tools/browser/browser-annotation-context.ts` 生成同步快照。空正文可以只发送批注；移除批注包后，发送入口不会重新从页面读取旧记录。编辑历史消息保留该消息原有的批注，独立于主输入框尚未发送的草稿。

`PendingPromptSubmission.browserAnnotationContext` 保存发送时的批注快照，空值表示没有批注。快照与待发送记录一起保存，失败、重启恢复及重试均复用原快照。发送成功只移除已发送且未改动的批注，保留期间新增或修改的意见；失败保留草稿。历史编辑先移除正文中的旧批注块，再附回原快照，避免重复追加。

普通提交首次发送时在待发送记录保存「生成交互界面（Beta）」的开启状态。重启恢复与重试读取原记录。旧记录没有该字段时按关闭处理。

## 四层状态放在哪里

| 状态层                | 具体字段或位置                                                                 | 实际用途                                                                                   |
| --------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| 应用层                | `loadStatus`、`daemonStatus`、模型与默认配置、`appOperations`                  | 整个 renderer 共用的启动和 daemon 状态；初始化或选项目窗口失败也归这里。                   |
| 目录层                | `projects`、`sessions`、`archivedSessions`、项目/分支字段、`projectOperations` | 记录有哪些项目和会话，以及某个项目操作是否失败；不保存某个会话正在发送的消息。             |
| 导航与 primary 视图层 | `activeSessionId`、`sessionView`、新会话页的已选模型/provider/权限模式         | `sessionView` 只保存当前 active 会话的权威 SSE 快照。                                      |
| 会话运行态层          | `newConversationRuntime` 与 `sessionRuntimes[sessionId]`                       | 保存本地 operation、待 SSE 确认的 prompt、编辑和队列动作；新建会话未拿到 ID 时先用前者。   |
| 输入框草稿层          | `composerDraftsByScope`                                                        | 保存 `new-conversation` 或 `session:<id>` 的结构化文字、引用与附件卡片；由 `composer-recovery.ts` 在本机保存并恢复。 |

`operation` 是一次异步动作的本地记录，带稳定 ID、所属会话和阶段；它不是完整会话数据。页面一律通过 `selectors.ts` 的 selector（把原始状态转换成页面语义的函数）读取 sending、opening 与作用域错误，不能跨会话遍历 operation 表自行判断。

## 文件职责表

| 文件                             | 职责                                                                                                                                                                                                                   |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `types.ts`                       | 共享状态、运行态、operation 和动作接口的唯一类型来源。                                                                                                                                                                 |
| `initial-state.ts`               | 创建初始字段与空 runtime；不注册事件、不读 `localStorage`、不调用 IPC。                                                                                                                                                |
| `store.ts`                       | 组合各 action creator，创建唯一 store，并按引用计数挂接/释放 daemon 与会话 SSE 监听；从 0 个监听重新变为 1 个时，调用专用 resync 为当前 active 会话补快照，不改变用户导航所有权。                                      |
| `selectors.ts`                   | 从当前会话和 runtime 推导页面可用的 sending、opening、局部错误和队列动作。                                                                                                                                             |
| `operation-state.ts`             | 以 operation ID 创建、确认、失败、删除或从新会话 runtime 绑定到真实会话 runtime。                                                                                                                                      |
| `error-state.ts`                 | 规范错误文本，并维护应用/项目范围 operation 的失败与清理。                                                                                                                                                             |
| `session-view-state.ts`          | 校验 active 会话和 cursor，判断快照能否覆盖当前视图，并按稳定 ID 对账 runtime。                                                                                                                                        |
| `session-view-actions.ts`        | 把已接受的 SSE 快照写入目录、导航和对应会话 runtime；这是状态写入动作，不发 IPC。                                                                                                                                      |
| `pending-prompt-state.ts`        | 决定 prompt 放在 transcript 还是 queue，并清理已被 SSE input/run 确认的本地覆盖。                                                                                                                                      |
| `bootstrap-actions.ts`           | 初始化、刷新 bootstrap 数据和 daemon 状态事件。                                                                                                                                                                        |
| `project-details-coordinator.ts` | 管理项目选择和每个项目详情的 generation（每次新意图递增的版本号）；`project-actions.ts` 与 `session-actions.ts` 共用它。打开会话也会领取项目选择所有权，旧 chooser、refresh、分支或打开会话 inspect 都不能覆盖新结果。 |
| `project-actions.ts`             | 选项目、读取 Git、分支和项目设置；详情写入先向 coordinator 领取 generation。只有仍拥有最新 generation 的失败才写到项目 operation 桶，过期请求只清理自己，不能在新操作成功后显示旧错误。                                |
| `project-git-scheduler.ts`       | 对 Git 刷新做延迟合并；在最后一个 store 监听解绑时取消尚未执行的刷新。                                                                                                                                                 |
| `session-actions.ts`             | 新会话、打开、fork、重命名、置顶、归档和删除；管理 primary 导航所有权，按用户总顺序写入默认模型和权限模式，并提供不改变导航的 resync。                                                                                 |
| `prompt-actions.ts`              | 普通发送、命令、编辑、停止和授权回复。                                                                                                                                                                                 |
| `composer-draft-state.ts`        | 纯状态转移：按 scope 保存文字/卡片，处理上传进度、成功、失败、取消、重试和 scope 迁移。                                                                                                                                |
| `attachment-actions.ts`          | picker、图片选择、拖放、剪贴板、上传、取消、重试和移除的副作用入口；真实路径不会进入 store。                                                                                                                           |
| `queued-prompt-actions.ts`       | 提升或取消某一条已进入服务端队列的消息。                                                                                                                                                                               |
| `composer-recovery.ts` | 草稿、未确认提交的本机保存与校验恢复；集中筛掉临时会话，写入返回成功或失败。 |
| `prompt-submission.ts` | 共用提交入口：合并重复点击、重试前核对、发送前确认保存、按结果清理草稿与运行态。 |
| `persistence.ts`                 | 安全读写 active session 的 `localStorage`；存储失败不会阻断聊天。                                                                                                                                                      |
| `helpers.ts`                     | 跨模块的无状态工具，如稳定排序、路径比较、标题与会话工作区推导。                                                                                                                                                       |
| `store-test-fixtures.ts`         | 仅给测试构造稳定的 bootstrap、会话和 window mock，不参与生产运行。                                                                                                                                                     |

## 新会话创建流程

入口是新会话页的 composer，调用 `startSession(content, options)`。

1. **入口 → 创建。** `session-actions.ts` 先在 `newConversationRuntime.operations` 写入 `create-session`，随后调用 `sessions.create`。
2. **调用返回 → 绑定状态。** main process 返回真实 `sessionId` 后，创建 operation 从 `newConversationRuntime` 原子移动到 `sessionRuntimes[sessionId]`；首条普通消息同时写为 `placement: transcript` 的本地 submission。
3. **是否接管页面 → 打开 primary。** 只有这次创建仍拥有当前导航代次时，才调用 `sessions.open(sessionId)`，并把返回 snapshot 写到 `activeSessionId/sessionView`；用户期间改去别的会话时，首条消息仍会发送，但不会抢回 primary。
4. **发送 → 等待 SSE。** 首条消息统一调用 `sendPrompt` 后标成 `accepted`；Skill 引用与正文按顺序放在 `items` 中，由运行时按引用的真实名称和路径加载。首条消息在确认接收前保留迁移后的草稿，与普通发送一致。打开失败会把错误留在新 session 的 `open-session` owner、向 composer 返回失败并保留草稿。IPC 只表示请求已接收，不能伪造 cursor 或 transcript。
5. **SSE 返回 → 清理。** `applySessionUpdate` 接受同会话、cursor 不倒退的快照；`reconcileRuntimeWithView` 按 input/run ID 清掉已经确认的 submission 与 operation。
6. **失败 → 留给所属页面。** 创建尚未返回 session 时，失败写回 `newConversationRuntime`；已拿到 session 后，失败写到对应 `sessionRuntimes[sessionId]`。SSE 已确认首条消息时，迟到的 IPC 失败不改写为失败。

## 附件从添加到消息展示的流程

附件和文字共用一个 composer scope。新会话固定使用 `new-conversation`，已有会话使用 `session:<sessionId>`，因此来回切换页面时不会把 A 会话的文字或卡片带到 B 会话。

`addPastedTextAttachment` 为自动折叠的长文本保留 `pastedText` 原文，随附件卡片迁移和本机恢复；原文不作为额外字段传给上传接口。`showPastedTextAttachment` 在一次状态写入中把原文追加到结构化正文并移除卡片，随后复用附件取消或清理流程。重复点击和迟到上传事件不会恢复卡片，手动上传的文本文件没有此入口。

1. **入口。** 文件选择、图片选择和拖放先由 preload 把文件交给 Electron Main；剪贴板图片以二进制交给 Main。Renderer 只收到安全展示名、大小、媒体类型、`draftId` 和一次性的 `sourceToken`，拿不到真实路径。文件夹入口保留在菜单里，但当前禁用。
2. **状态位置。** `attachment-actions.ts` 把候选项写入 `composerDraftsByScope[scope].attachments`，随后生成 `taskId` 并开始上传。卡片顺序就是用户加入顺序；即使 daemon 对相同内容复用了同一个 asset，多个 UI 卡片也不会自动合并。
3. **上传事件返回。** Main 持有文件流、并发队列和取消控制，通过 `attachments.onUploadEvent` 返回 progress/success/failed/cancelled。`store.ts` 只注册一份引用计数监听；事件必须同时匹配 `scope + draftId + 当前 taskId` 才能改状态，所以重试后的旧事件会被忽略。
4. **发送快照。** 只有文字非空或至少有一张卡片，且所有卡片都是 ready 时才允许发送。点击发送会复制有序的 `{ assetId, intent, displayName }` 快照；上传中的变化不会修改这次请求。纯附件消息允许 `content` 为空。
5. **新会话迁移。** session 创建成功后，`new-conversation` 的文字和附件在一次 store 写入中迁移到 `session:<id>`。创建失败不迁移；打开或首条发送失败时草稿留在新 session scope，避免重新上传和双份卡片。
6. **IPC 与 SSE 对账。** IPC 成功只代表 daemon 接受请求，本地 submission 继续显示。权威 snapshot/SSE 出现同一个 input ID 后，才移除 optimistic 消息；成功清理也只删除仍与发送快照匹配的文字和卡片，发送后新加的附件不会被误删。
7. **历史展示。** 权威消息中的 `attachment`/`transformation` part 直接进入 transcript。安全位图缩略图从 daemon 副本读取，并校验媒体类型和真实文件头；SVG、HTML 或伪装内容只显示文件图标。打开和另存为都走专用附件 IPC，不生成 `file://` 或裸下载 URL。
8. **编辑。** 最近一条用户消息可以只改文字。附件卡片只读，提交时从权威 input 重新取得原有 ordered refs，不从页面反推、不重新上传。

草稿按 scope 保存在数据根 `data/desktop/composer-recovery.json` 中，输入变化延迟 250ms 异步保存，窗口关闭握手会等待保存回执；发送记录在 IPC 调用前等待原输入 ID、正文和有序附件快照写盘成功。重启不自动发送，上传完成的附件保留资产引用，上传未完成或已失败的卡片提示移除后重新选择文件。临时会话不写入；删除会话和切换数据目录时清理对应记录。草稿保存失败会提示复制重要内容；发送记录保存失败会停止提交，保留原 ID 和草稿，避免重启后以新 ID 重复执行。已经发送的附件由 daemon 资产和会话引用恢复。支持图片的模型直接接收原生图片；不支持或图片能力未知的模型收到受控附件资源提示，由主 Agent 按需调用 `ImageToText` 做纯本地 OCR。OCR 只能提取可见文字，不能描述图片。PDF/Word/文本提取、工具挂载、分片上传、文件夹遍历和 Blob GC 仍属于后续阶段。

## 发送失败恢复

`composer-recovery.ts` 校验本地记录，保留原输入 ID，将关闭时仍未确认的提交恢复为待核对状态。`prompt-submission.ts` 是普通发送、首条消息和重试的共用发送与结果处理入口。`retryPromptSubmission` 先通过 `sessions.checkPromptAccepted` 读取服务端记录：已接收就清理匹配草稿并等待真实消息；明确未接收时才使用原 ID、原有序内容和附件重新提交。读取失败时不发送，不因错误生成新 ID；服务端的输入 ID 去重继续防住查询与提交之间的并发。快速重复点击同一提交只发一次，正文、附件和当前应用上下文均相同的失败发送会复用原 ID；普通发送严格使用当前上下文，显式“核对并重试”保留原请求快照。

权威快照确认输入时，只清理仍与提交内容一致的草稿和已发送附件；发送后新写的文字与新加附件保留。不同内容、附件顺序或新选择的上下文仍视为用户的新消息。错误通知的刷新入口只读状态，编辑入口只打开原消息编辑框；用户明确提交编辑后才开始新的执行。重复打开编辑入口只聚焦同一编辑状态，保留未提交文字。

本机记录分别保存当前草稿和未确认提交；恢复时不从提交记录反填草稿，因此手动清空的内容不会重现。提交记录不重复保存可由 `items` 推导的 `content`，相同的 `draftDocument` 也不重复写入。纯草稿清理与快照对账统一放在 `composer-draft-state.ts`。

## 普通发送与排队发送流程

入口都是已有会话 composer 的 `sendMessage`。

### 普通发送

1. **入口 → 分类。** `classifyPromptPlacement` 同时看当前会话的权威 run 和本地未确认 submission。两者都没有进行中工作时，固定为 `transcript`。
2. **调用 → 状态写入位置。** 在 `sessionRuntimes[activeSessionId]` 写入 submission 与同 ID 的 `send-prompt` operation，再调用 `sessions.sendPrompt`。
3. **IPC 返回 → 保留覆盖。** 成功后 operation 为 `acknowledged`，submission 为 `accepted`；它们仍保留，直到 SSE 确认 input ID。
4. **SSE 返回 → 清理。** 快照确认 input 后清理 operation；正文消息可见或对应 run 已结束时，再移除本地 submission。取消的排队任务不会生成正文，也按对应 run 的结束状态清理，避免重新显示“等待处理”。这里只清理本地占位，不重新提交输入。普通发送不会传给 `PendingPromptQueue`。
5. **失败 → 重试。** 未被 SSE 确认时，把该 submission 标为 `failed` 并保留错误；同内容重试沿用原 ID 和 placement。

### 排队发送

如果已有 pending/running run，或第一条本地 submission 仍是 `submitting/accepted`，第二条会在点击时固定为 `placement: queue`。后续步骤与普通发送相同，但组件会立即把它传给 `PendingPromptQueue`，因此 SSE 尚未到达也有可见反馈。失败的 submission 无论原 placement 都保持可见，方便重试。

服务端快照中的 pending run 也会显示在队列：若没有 running run，最早 pending run 是即将执行的 active candidate，会被隐藏；其余 pending run 才是实际队列。提升/取消只在 `queuedPromptActions[sessionId:runId]` 记录自己的 pending、acknowledged 或 failed 状态，随后由 run 的 SSE 状态确认并清理。

## Primary SSE 所有权与会话切换

renderer 只有一处订阅入口：`store.ts` 的 `attachDesktopSessionEvents`。第一个调用者注册 `sessions.onUpdated`，后续调用只增加计数；最后一个清理函数解除订阅并取消 Git 刷新，因而不会留下重复监听。若曾全部解绑，下一次从 0 变为 1 时调用 `resyncActiveSessionSnapshot` 对仍是 active 的会话补快照；它不会推进导航代次、不会替换在途 `open-session`，同一轮的第二个引用也不会重复打开。

所有权威 durable `SessionView` 状态更新统一收口于唯一的对账入口 `applySessionUpdate`：
- SDK 的快照和结构变更、临时会话从 IPC 收到的完整快照，都经过该入口对账；
- 各 feature actions（prompt、attachment、goal、project）只修改其自身的 operation/draft/view 临时交互状态，不直接绕过权威入口伪造持久化 terminal 状态；
- 打开会话 `openSession` 在验证 generation 与 operation 所有权后，仅将初次权威 snapshot 与项目工作区原子写入，随后由 `applySessionUpdate` 负责后续所有增量对账；
- 系统通知由全局活动订阅触发，不依赖当前打开的 `SessionView`；通知处理不二次分发或重新应用会话事件。

普通聊天的连续文本合并后只更新文本部件和游标。临时会话和辅助窗口继续使用 IPC 投递：Renderer 用 `applySessionPartDeltas` 校验会话、部件与文本偏移，写入本地视图后发送 ACK（消费确认）。Main 每个订阅只保留一条在途更新，未确认期间最多缓存 500 项或 1 MiB 文本增量。结构变化、缓冲超限、应用失败或 5 秒内未确认时，以最新完整快照恢复。

打开会话的流程如下：

1. **入口 → 标记所有者。** 路由或侧边栏调用 `openSession(sessionId)`；它推进导航代次，在该会话 runtime 写 `open-session` operation，并先把该 ID 设为 active。
2. **调用 → 获取 primary snapshot。** `openPrimarySession` 调用唯一的 `sessions.open(sessionId)`。
3. **返回 → 只让当前请求写入。** 只有 active ID 仍相同、operation ID 仍是 pending 时，返回 snapshot 才能写入 `sessionView`。重复打开同一会话时，旧 `open-session` operation 先被移除。
4. **SSE 返回 → 防倒退。** `acceptActiveSessionView` 只接受 active 会话、且 cursor 不小于当前 cursor 的更新；背景会话更新和旧 cursor 直接忽略。
5. **清理位置。** 成功的打开 operation 被删除；请求失败只在它自己的 runtime 留失败。fork、归档、删除和新建会话都会推进导航代次，迟到的请求不能抢回 primary。

## IPC/SSE 对账顺序

IPC 说明 renderer 请求有没有被接受；SSE/snapshot 才是会话的权威事实。两者可按任意顺序到达。

| 到达顺序     | 状态写入与返回处理                                                                                                                                         |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| IPC 先成功   | operation/submission 进入 `acknowledged/accepted`，保留本地覆盖；SSE 含相同稳定 ID 后由对账函数删除它。                                                    |
| SSE 先成功   | `applySessionUpdate` 先按 input/run/operation ID 清理覆盖；后续 IPC 成功只处理自己的 ID，后续 IPC 失败先检查是否已确认，已确认就按成功清理，不反转为失败。 |
| 用户切换会话 | 旧请求仍只更新旧 `sessionRuntimes[oldId]`；active selector 只读取新会话 runtime，因此新页面不会被锁住或显示旧错误。                                        |
| 快速连续发送 | 第一条未被 SSE 确认时仍算进行中工作；第二条被固定为 queue，两个 input ID 分别由 SSE 接管，不相互覆盖。                                                     |

## Operation 与错误生命周期

operation 的阶段是 `pending`、`acknowledged`、`failed`。

| 阶段           | 何时写入                                                                              | 后续处理                                                                 |
| -------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `pending`      | 点击动作时，由 `beginOperation` 或 scoped operation helper 以唯一 ID 写入所属 scope。 | 页面 selector 只锁需要锁的控件。                                         |
| `acknowledged` | IPC 接收成功但仍要等 SSE 证实结果时。                                                 | SSE 对账到稳定 ID 后删除。                                               |
| `failed`       | IPC 失败且 SSE 尚未证明成功时。                                                       | 错误留在最具体的 owner，重试同类动作会清掉旧失败；成功或明确清理时移除。 |

完成后不需要 SSE 的操作（例如编辑、停止、授权回复和项目动作）在 IPC 完成时删除。Slash Skill 不再创建单独的命令 operation，而是作为普通 prompt submission 跟随 input/run 对账。失败操作不进入全局 `error`：应用失败在 `appOperations`，项目失败在 `projectOperations[projectId]`，新会话失败在 `newConversationRuntime`，会话失败在 `sessionRuntimes[sessionId]`，prompt/排队项的错误跟随各自实体。这样切换会话不会串错错误。

## 新增状态或动作的放置检查清单

- [ ] 先判断 owner：全局应用、某个项目、当前导航，还是具体 session/new conversation。
- [ ] 共享类型只放在 `types.ts`；初始字段放在 `initial-state.ts`。
- [ ] 纯判断、cursor、placement 或对账规则放到对应 `*-state.ts`；不要把它们复制进 action 或组件。
- [ ] 需要 IPC 的用户动作放到职责相符的 `*-actions.ts`，通过 `set/get` 更新 store，不直接调用另一个 action 模块内部函数。
- [ ] 每个异步动作使用稳定 operation ID，并只确认、失败或删除自己的 ID；跨模型/权限的默认设置和跨入口的项目详情必须共用最新意图协调器。
- [ ] 会影响页面 pending/error 的规则增加到 `selectors.ts`；组件不遍历 operation 表自己拼规则。
- [ ] 需要 SSE 确认时，同时覆盖「IPC 先到」「SSE 先到」「切换会话后返回」测试。
- [ ] 新文件保持依赖向上：`types` 与纯状态模块不导入 action 或 store；action 由 `store.ts` 组合，目录入口和组件只消费它们。

## 不可破坏约束

1. 背景会话不能调用 primary `sessions.open`。
2. 旧 operation 只能结束自己的 ID，不能结束较新的 loading/sending。
3. SSE 已确认成功后，迟到的 IPC 失败不能改回失败。
4. 一个会话的错误不能显示到另一个会话。
5. active view 只接受同一 session 且 cursor 不更旧的更新。
6. 普通发送不能短暂出现在 `PendingPromptQueue`。
7. 真正排队的消息在 SSE 到达前必须立即可见。
8. 快速连续发送时，未确认的本地 submission 仍算进行中工作。
9. 组件通过 selector 取得 operation 语义，不自行遍历 operation 表。
10. renderer 不生成假的服务端 cursor，也不伪造权威 transcript。
11. operation、submission 与 queued action 用稳定 ID 对账。
12. 成功 operation 会清理；失败状态有明确可见 owner，不能无界积累。
13. renderer 永远不保存附件真实路径；上传错误也不能包含路径、授权值、source token 或堆栈。
14. production 构建在 daemon 声明附件能力时默认开放；`VYKOR_DESKTOP_ATTACHMENTS=0` 关闭时 picker、drop、paste 和附件发送入口都不能绕过，但纯文字发送保持原流程。

## 后台活动与通知

主进程把全局事件转换成 `DesktopActivityUpdate`，经 `store.ts` 的活动订阅交给 `activity-state.ts`。后者保存各会话和定时运行的最新状态、已读位置与通知位置，返回本次需要发送的通知；`store.ts` 再读取通知偏好并调用桌面通知入口。历史回放和初始快照只恢复状态，不重新弹出旧通知。

需要处理权限请求时，通知将当前 `permissionId` 作为独立字段一路传给主进程，不从去重用的 `eventId` 反推请求。主进程据此读取后台请求，决定可用动作并提交准确的授权回复；通知不使用当前页面选中的会话或权限请求替代原目标。

普通会话的完成、失败和等待回复按状态变化产生提醒。子会话和独立定时会话的完成结果由所属任务汇总，但它们需要人工授权或回复时立即提醒，并携带实际等待的会话 ID。目标模式的问题使用 `attentionId` 区分每次提问，避免没有授权记录的问题被漏掉，也避免同一个问题重复提醒。

带 `scheduledRunId` 的会话运行由定时记录统一发送结束通知，包括在已有对话中执行的定时任务。是否属于定时执行以当前运行判断；独立定时会话以后收到的普通用户消息照常提醒，不能被会话保留的旧定时标记屏蔽。定时通知携带运行记录中的 `sessionId`，点击后由根路由打开原对话；尚未创建会话的失败没有可打开的对话 ID，不使用当前页面的会话替代。窗口焦点、通知偏好和原生投递确认由主进程托盘模块判断。

新增通知状态规则放在 `activity-state.ts`，副作用沿用 `store.ts` 的统一活动入口；对应回归测试放在 `__test__/activity-notifications.test.ts`。

## 测试归属

| 测试文件                                                   | 主要保护的规则                                                                                           |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `operation-state.test.ts`、`error-state.test.ts`           | operation ID 所有权、失败隔离和清理。                                                                    |
| `pending-prompt-state.test.ts`                             | placement、稳定队列 action key 与 SSE 队列对账。                                                         |
| `session-view-state.test.ts`                               | active session 与 cursor 防倒退、runtime 对账范围。                                                      |
| `runtime-cleanup.test.ts`                                  | primary 离开后，只释放已确认的本地覆盖，保留仍在执行或失败的状态。                                       |
| `selectors.test.ts`                                        | 新会话/当前会话的 sending、opening 和错误作用域。                                                        |
| `prompt-actions.test.ts`                                   | 发送、快速连续发送、编辑、停止、授权、排队操作、后台成功后的覆盖清理，以及 SSE 先确认后的迟到 IPC 失败。 |
| `session-actions.test.ts`                                  | 新建/打开/fork/归档/删除的导航所有权、后台创建清理和 primary 防抢占。                                    |
| `project-actions.test.ts`、`project-git-scheduler.test.ts` | bootstrap、项目错误隔离、项目响应过期和 Git 刷新清理。                                                   |
| `store.integration.test.ts`                                | 监听器只订阅一次且可释放重挂、跨模块快速发送、SSE/IPC 对账与跨会话错误隔离。                             |
| `permission-card.test.ts`                                  | 单个授权项 pending 时禁用两种决定，并在卡片内显示该项错误。                                              |

修改这些规则时，优先在对应职责测试中增加断言；跨模块竞态才放入 `store.integration.test.ts`。

### 附件准备与失败反馈

`attachment-actions.ts` 统一处理文件选择、拖放和 `addClipboardFiles` 的准备过程。`DesktopComposerDraft.attachmentPreparation` 仅保存本次运行中的准备数量与错误；稳定标识用于在草稿迁移后找到当前归属，草稿被删除后不重新创建。准备期间输入区阻止发送，正文保持独立。上传回调按 draftId 和 taskId 找到当前草稿，终态忽略迟到结果；重试会创建新的 taskId。图片预览失败只属于卡片本地状态，不改变上传状态。

## 停止与上下文读取反馈

`interrupt` 复用现有运行操作保存停止中状态，同一会话、同一运行的 pending 停止请求只发送一次。带 `expectedRunId` 的请求收到 RPC 应答后仍等待会话更新确认该运行终止，由已有运行态收尾逻辑清除；迟到应答不改变新运行。主聊天与侧聊分别通过各自会话的 selector 读取停止状态。

`refreshContextUsage` 保留最近成功快照，并向显式打开用量面板的调用方返回 true（已更新）或 false（读取失败、不可用或格式无效）。同会话被后台刷新接替时，旧调用等待最新读取结果；会话已切换时返回 undefined。后台刷新仍可忽略结果，面板自身负责短期加载与重试反馈，不增加一份全局加载状态。

普通草稿和待提交身份由 `composer-recovery.ts` 异步读写 `window.desktop.businessData`，bootstrap 完成分类与恢复后才设为 ready。发送原 inputId 成功持久化后才发请求；失败保留正文和原身份。临时及 linked-chat 草稿在导出前过滤。

## 运行中补充

`sendMessage` 为本次提交固定投递方式和目标 Run，恢复时以同一 Input ID 核对。侧聊使用显式会话目标发送、提升、取消和恢复草稿。队列显示从目标 Run 已应用的输入列表判断何时结束等待。

完全访问下直接补充的消息先显示在对话流里，接收后标记为「等候进入当前回复」。目标 Run 实际应用输入后，服务端消息按同一 Input ID 替换临时显示。补充失败时，待处理区提示原因并提供恢复草稿或重试入口。

`sidebar-query.ts` 保存当前页面的限权连接，统一通过公开 SDK 查询活动、归档、项目和搜索。切换时终止在途请求，回包还要核对取消状态。`bootstrap-actions.ts` 分别读取本机根、侧栏和运行配置。刷新侧栏时，同一后台尚未返回的运行配置仍可更新。侧栏只显示查询核实的 ID。未导入的旧草稿等 daemon 可用后再分类，导入成功后才启用自动保存和持久会话发送。

草稿恢复与打开会话可以并发。恢复的待发送项按输入 ID 并入当前运行状态，当前请求已有的状态优先。若当前快照已确认原输入受理或完成，沿用普通会话更新的核对流程处理。一次恢复中，已处理的输入不会因后续旧数据分类再次出现。主窗口开始初始化时补读迁移后的活动游标；实时活动已经到达时继续使用当前状态。
普通发送经 [ordinary-prompt.ts](./ordinary-prompt.ts) 调用限权 SDK。Desktop 和 Web 用同一套提交及核对判定，Desktop 文件与 Web 本地存储复用草稿编解码。[ordinary-creation.ts](./ordinary-creation.ts) 用保存的请求核对并继续创建，创建与首条消息各有独立 ID。页面标记待核对并保存原请求，运行进度来自 SDK 快照和事件。

恢复先查询原 ID 的创建或受理结果。已核实成功时可以在关闭写权限后接回原会话；只有确需创建或发送时，共用提交函数才检查当前库和对应写权限。权限不足时保留原记录，不能借恢复入口重发。
