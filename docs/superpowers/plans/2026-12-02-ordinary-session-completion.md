# 普通会话脱离 Electron 的最终收口

**目标：** 在本轮完成临时会话、侧聊、Agent 详情及剩余普通调用的独立 Web 路径，统一审核和验收，不再逐批交回用户。

**状态：** 普通会话迁移已完成，包含本轮附件、Read 图片之后的剩余独立 Web 入口。原生能力、管理与离线本机文件继续由具体宿主提供。

**架构：** 延续已确认方案。普通请求走公开 SDK，daemon 核对项目、原客户端归属和记录。受信签发者可用通用 `clientId` 保持续签身份，默认普通凭据自有客户端；页面不能自报另一个所有者。原生绑定、管理与离线文件能力继续独立。

## 实施与边界

- [x] daemon 用通用客户端归属替代 Desktop 专属门槛。写权限描述返回 `clientID`：这是当前内存归属的不可变标识，重启或上一归属终结后改变。四个临时 SDK 方法都传原 `clientID` 和 `libraryID`；旧请求不能在新归属中重建空会话。
- [x] 创建、状态、重试、显式删除和到期清理共用同一原记录判定，增加独立创建标记，避免相同 ID／毫秒时间误认。删除前后核对原临时树，拒绝误删持久或外来子记录。
- [x] 同一客户端先签新凭据再撤旧；最后有效凭据到期或撤回才撤销临时读写并清理。断网不等于销毁。Desktop 文档结束仍显式关闭其客户端；Web 显式关闭自己的临时 ID，异常退出由凭据到期兜底。同一 token 的多个页面属于同一授权客户端，不声称页级安全隔离；独立签发的 token 默认隔离。
- [x] 复用现有临时、侧聊和 Agent 接口及组件，在 Web 接入真实创建、发送、读取与关闭。清除以 `window.desktop` 是否存在决定普通 SDK 分流的条件；宿主调用只在实际使用原生能力时发生。待核对的创建、输入和销毁保留原 ID，换库／归属后不自动重放。
- [x] 修复已确定的 Windows PTY 关闭竞态；保留对真实父／孙进程和宿主退出的核验，不以屏蔽日志、跳过资源释放代替修复。
- [x] 对本轮增量独立审核、修复并复核，运行受影响回归、公开 SDK 契约／构建、类型、架构、退役 UI、文档及 Desktop 全套。真实 Chrome 不提供假 preload，覆盖临时／侧聊／Agent、断线、重启、授权切换与丢失回包。

## 文件与职责

- `packages/server/src/http/control/session-access.ts`、`routes/auxiliary-sessions.ts`、`http/server.ts`：凭据、客户端生命周期、临时记录归属与真实路由。
- `packages/domain-contracts/src/sessions/ordinary-access.ts`、`packages/client/src/resources/session/session-read-resource.ts`、`packages/daemon-admin/src/workspace/session-access-resource.ts`：现有对象式 SDK 与内部签发接口；不增加通用客户端框架。
- `apps/desktop/src/main/features/session/renderer-session-access.ts`：可信 Desktop 引导和续签交接；不承担普通会话创建／消息代理。
- `apps/desktop/src/renderer/src/components/desktop/shell/`、`tools/agents/`、`tools/side-chat/` 和 `stores/desktop-session/`：页面入口、读取范围、草稿与待核对请求；不在页面判断服务端授权结果。
- 对应分类的 `__test__/` 和现有 `session-sidebar-smoke.mjs`：从生产入口验收，夹具只准备数据和外部依赖。

## 执行记录

本轮开始的工作树已经包含前轮附件和 Read 图片改动，全部保留；分支 `codex/desktop-daemon-direct-phase-1`，起点 HEAD `0d683d546`。仅针对本轮增量审核，不以总 HEAD 差异混入前轮工作。未经后续明确要求，不提交或推送。

## 最终职责与使用入口

独立 Web 沿用 Shell 的地址／普通凭据连接入口，凭据只放内存。`web-conversation.tsx` 共用主会话、临时会话、侧聊和只读 Agent 详情；`web-session-controls.tsx` 提供普通配置、分支、归档／删除、目标和工作流等操作。所有请求均经现有 `SidebarConnection` 委派公开 SDK，缺少对应 daemon 能力就说明原因，不回落 Main 的实例权限。

临时客户端的 `clientId` 是可信签发方使用的续签别名，页面使用的 `clientID` 是 daemon 为这一轮内存归属生成的标识。临时四个 SDK 方法要求原 `clientID` 与 `libraryID`，能力版本为 `auxiliarySessions: 2`；不新增另一套 SDK。记录创建标记由 `SessionRepository` 统一分配，不对外返回，状态、重试和清理共用它核验原树。

Main 继续持有实例凭据、发现／启动 daemon，向可信顶层文档交付普通凭据；保留原生宿主绑定、管理、系统打开／另存和离线本机文件。普通 UI 不再依赖这些功能才能读取或发送。插件脚本继续隔离；原生请求仍由 daemon 定义、授权和派发，具体宿主实现。

关闭会话先占据专属关闭位置，阻止新增运行与目录预热，再中断并等待已受理的工作退出；等待前后核对原临时树。其他独占维护冲突仍返回忙碌。维护重启在关闭整个应用前撤销普通凭据和到期计时器，不在已持有的全局关闭位置中再次申请会话关闭。

持久分支、消息编辑和目标请求按原请求 ID 分别保存，在现有浏览器锁内读取和分配，核实后只清理本条。目标请求区分待处理、成功和明确失败；待处理用原内容重交，让 daemon 判断是否继续派发，失败核实后可按最新目标修正。多个观察者各自核对本路事件顺序，共享最高水位仅用于后来重开，慢的一路不会因另一观察者提前收到事件而失效。

回退以停用不支持的普通操作或整体回退配套版本为单位。结果不明的创建、输入、分支、编辑和目标请求继续用原 ID 核对；换库／临时归属后不重建，也不由 Main 用管理权限代重试。原生能力与本机离线操作继续独立可用。

## 验收记录

- 公开 SDK 构建及255项测试通过，消费者编译、78项边界检查及4项公开API契约检查通过；SDK、Domain、管理包、Server、Services和server-client类型检查通过。
- Server普通权限与生命周期70项、关闭相关76项、维护关闭29项、Services创建标记7项通过；最终跨SDK观察关闭和原客户端归属共7项真实HTTP回归通过。Main凭据恢复19项、真实连接发现15项通过。
- 真实Web入口覆盖临时创建／发送／销毁、丢回执、换归属与换库、侧聊、Agent、普通操作。恢复文件15项、目标两项真实入口、分支与编辑多页、并发观察快慢流均通过。独立审核发现已修复，定向复核没有未解决生产问题。
- 最终SDK、Web与Electron源码构建通过。Windows Chrome的 `web-auxiliary`、`web-write`、`web` 三个模式均通过，未提供假preload：覆盖临时／侧聊／Agent、原ID编辑恢复、续签、断网、重启、撤权、多页关闭，以及普通创建／发送丢回执、队列、停止、审批、列表、图片和实际会话文件。Read与附件专项的前轮Chrome证据保留在各自记录，本轮不重复运行这两套。
- 迁移产物4项、目录边界6项及实际Windows PTY关闭8项通过，更新打包检查通过。PTY专项已接入Desktop默认测试入口；正常关闭无 `AttachConsole failed` 输出，真实活进程的控制台读取错误仍可见。没有用跳过释放或屏蔽stderr处理异常。

Desktop全套执行了4310项，发现7个测试文件仍模拟已退役的普通发送IPC，产生54项失败和随之而来的未处理拒绝。只修订这些夹具，移除其普通发送IPC，显式准备原会话读取范围并在SDK边界控制回执；保留原请求ID、附件、插件准备与竞态断言。修订后7文件108项全部通过，退出0、无stderr或未处理拒绝；其余505个文件在全套中通过，另有2文件／3项按既有配置跳过。遵照预算要求没有再重复整套；前述被失败短路的脚本检查已单独补跑通过。

浏览器复验入口为仓库根的 `node apps/desktop/scripts/session-sidebar-smoke.mjs web-auxiliary`、`web-write` 和 `web`。构建告警仍为已有OpenUI／zod、文档转换依赖的浏览器外部化与分块体积提示，未放宽检查。

验收平台为Windows源码构建与Chrome；未执行安装包及macOS／Linux／WSL实机验收。浏览器新副作用请求的本机恢复协调仍要求Web Locks和安全上下文。原生能力、管理和离线本机文件保留各自宿主边界，不能据普通Web通过推断这些原生平台均已验收。
