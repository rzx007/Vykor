# 桌面全局行为

会话事件桥接、全局快捷键和通知宿主。

## 放置边界

放置贯穿桌面生命周期的事件接入；页面自己的交互放回页面分类。

组件、模型、类型和 hook 按本功能共同维护。测试、测试辅助文件和基准测试统一放在同级 `__test__`，沿用被测功能的文件名。

## 主要文件

- [桌面路由](../../../router.ts) 在页面读取会话前接入后台连接通知。宠物窗口不接入。
- [use-desktop-shortcuts.ts](use-desktop-shortcuts.ts)
- [desktop-toast-host.tsx](desktop-toast-host.tsx)

## 维护约定

新增独立子功能时同步补充 README 和父级导航。移动文件时更新导入、动态导入与测试 mock，不保留旧路径转发文件。完整规则见 [Desktop 协作约定](../AGENTS.md)。

- [plugin-apps](plugin-apps/README.md)：根节点拥有 MCP Apps 常驻 iframe，侧栏只提供位置；Main 保留原会话、后台和操作权限。
- [desktop-extensions](desktop-extensions/README.md) 管理主窗口插件浮窗、起始页隔离文档与浏览器 SDK 的消息端口。

`web-session-shell.tsx` 为普通浏览器提供内存授权、会话分组、搜索和聊天。选中后通过 SDK 读取会话视图，复用 Desktop 聊天记录和生成图片组件。图片原文、文件、普通创建和文本发送使用同一限权连接。切换、重开、断线和撤权会取消旧视图上的图片读取。Web 草稿与原请求保存在浏览器本地存储，凭据只保存在连接内存中。插件与原生能力由具体宿主提供。

`web-prompt-composer.tsx` 和 `web-session-creation.tsx` 在分配新 ID 前，通过浏览器 Web Locks 协调同来源页面的恢复记录，重读已有请求并优先核对原 ID。锁只覆盖本机记录的读取和保存，网络请求交给共用提交函数与 daemon 的同 ID 受理规则处理。新提交需要支持 Web Locks 的现代浏览器及安全上下文（HTTPS 或 localhost）；不具备时仍可核对已有请求。Shell 持有导航版本，迟到的创建结果可以更新列表，不能抢走用户后来选择的会话。

首次读取失败后可点击“刷新列表”重试：列表刷新成功会更新 Shell 内的读取版本，取消旧会话观察并重新读取当前选中的会话，清除旧错误；地址和凭据相同仍复用原 SDK 连接。流已经建立后的断线恢复继续由 SDK 负责。对应回归放在 `__test__/web-session-shell.test.tsx`。

首次连接、活动刷新和手动刷新共用同一连接上的目录请求序号。较早结果只在没有更新目录结果时写入，权限查询较慢时目录可以先显示。连接表单和侧栏启动时即可使用。选中会话后再加载聊天模块，首次展开“新建会话”时再加载表单。收起表单保留草稿和当前上传。

Web 展开 Read 工具详情后通过 SDK 显示历史图片。大图可缩放和下载。权限失效时关闭旧预览。构建后可从仓库根运行 `node apps/desktop/scripts/session-sidebar-smoke.mjs web-read-images` 验证真实 daemon 和 Chrome 的这条路径。

`web-conversation.tsx` 共用主聊天、临时聊天、侧聊与 Agent 详情的正文、图片、队列和普通审批；Agent 详情带真实父会话和任务 ID，只读。`web-session-controls.tsx` 在原观察范围内提供重命名、置顶、执行设置、持久分支、归档、删除、压缩、编辑最近消息，以及目标、工作流和上下文用量入口。原生 Review、Git 和终端仍由桌面宿主提供。

目标、分支和编辑通过已有 `web-composer-recovery.ts` 按原请求 ID 分别保存；分配前在 Web Lock 内重读同一意图，完成后只清理本次核实记录。多页不能覆盖或删除对方待核对请求。目标核对 `completed` 后读取当前目标并结束恢复；`failed` 后读取最新版本，允许修正并新提交；`pending` 继续原 ID、原参数交给 daemon 判断和恢复派发。正文提交编辑时固定原会话、来源消息与有序附件，等当前控制操作完成再受理。同一来源的核对只清对应编辑，即使来源已不在正文也保留原编辑核对入口。

`web-temporary-chats.tsx` 只在本页内存保存自己创建的临时 ID、原 `libraryID` / `clientID`、草稿和待核对输入。同 token 多页共用服务端授权客户端，页面关闭按钮只请求销毁本页持有的 ID。创建和关闭回执不明时先核对原记录；换库或客户端身份后保留原请求并提示，不能自动重建或重放输入。异常关页由凭据撤回/到期清理；断网不等于销毁。临时草稿不写浏览器本地存储。

`__test__/web-auxiliary.test.tsx` 从真实 Web 页面连接同目录测试脚本启动的 Node daemon；只准备初始项目/Agent 数据和模拟丢回执，普通创建、发送、授权、侧聊与关闭均走生产 SDK 和 HTTP 路由。构建后运行 `node apps/desktop/scripts/session-sidebar-smoke.mjs web-auxiliary`，复核真实 Chrome 无 preload 的临时、侧聊、Agent、多页、断线和重启。

`web-attachment-draft.tsx` 为 Web 现有消息和新会话表单复用附件上传与卡片状态。选择、拖放和粘贴都上传 `File` / `Blob`；浏览器本地存储只保存展示信息及原提交身份，不保存文件字节。上传回执不明先核对草稿，同一连接下切换或重新打开会话复用原上传及卡片；组件卸载只解除界面订阅，明确取消或移除才清理草稿。重新授权或真正刷新浏览器页面后没有原文件来源，要求重新添加附件。`web-session-creation.tsx` 在创建前保存首条消息的原 ID 和有序附件，创建与首条消息分别核对；纯附件首条消息也走同一路径。

普通 Web 会话的新业务请求不拼装库或客户端身份。创建、消息和需要恢复的操作先由 SDK `prepare` 返回 `recovery`，页面沿现有草稿和请求记录保存原业务内容、原 ID 与恢复记录。库 ID 仅用于本机草稿分区和观察结果。临时聊天使用 `{ temporary: true }` 捕获原所有者，页面内存中的创建、消息和控制请求持续转交同一份恢复记录；换库或所有者后由 SDK 拒绝旧请求，页面保留待核对状态。
