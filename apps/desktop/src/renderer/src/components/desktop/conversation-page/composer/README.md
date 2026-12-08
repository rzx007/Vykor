# Composer

Composer 是会话页的结构化输入入口。它负责编辑文本、选择 Skill、执行 Slash 命令、添加上下文和管理待发送附件，但不直接执行 Agent 工具。

## 入口语义

| 入口 | 作用 |
| --- | --- |
| 普通输入 | 编辑用户请求文本。支持电脑操作的 Windows 主聊天可直接用自然语言描述电脑任务。 |
| `/` | 打开命令与 Skill 面板；首字符可显示会话命令，中间位置只显示允许插入的能力 |
| `$` | 打开 Skill 面板并插入结构化 Skill mention |
| `@` | 打开“添加上下文”面板并在光标位置插入上下文引用 |
| `+` | 用鼠标打开与 `@` 相同的“添加上下文”面板，不改写正文 |
| 拖拽/粘贴 | 添加附件，继续使用独立的附件上传链路 |

`@` 与 `+` 共用 Context Picker，可选择插件或添加上下文；Skill 仍使用 `/` 或 `$` 入口。

主会话与侧栏会话通过 `useComposerCatalog` 按当前工作目录加载命令、Skill 和插件。打开已有主会话时，同一个 `GET /context/composer-catalog` 请求也读取初始用量，两者共享本次读取的技能文件和已校验插件。用量面板的显式刷新仍走独立接口。切换会话或工作目录时，输入框会丢弃迟到的响应。

聊天收到成功的技能安装回执后会重新请求目录，用户可在同一会话的 `/` 或 `$` 面板选择新技能。

达到 5,000 字符或 20 KiB 的纯文本粘贴仍自动生成 `pasted-text.txt` 附件。卡片上的“在文本框中显示”胶囊按钮把原文追加到当前输入框，保留已有引用与其他附件，同时移除对应卡片并聚焦正文；上传中或上传失败也能转换。只读或发送中不提供此操作，手动选择的 TXT 文件不受影响。

## 当前范围

Context Picker 当前提供：

- 文件和文件夹：继续调用现有文件选择与附件上传逻辑。
- 计划模式：独立切换当前会话的 `workMode`，保留原授权档位；支持从标记或 `/plan` 退出。
- 历史对话：插入结构化、只读的会话引用。
- 观察进度：普通主会话可以用同一份列表按标题选择要观察的会话，选中后在草稿首行填入观察指令。
- 插件：按服务端目录插入本轮插件引用，后端决定实际可用的 Skill、工具与 Agent；选择插件不授予执行权限。
- 目标：进入独立目标输入模式；提交后由会话级 Banner 展示和控制状态。

目标暂停时若补充消息仍在处理，可以点击“排队继续”。后台为每个目标保留一个待继续请求，
所有补充消息处理完后重新检查目标版本、批准与预算，只启动一次。Banner 可取消排队；
暂停、取消、编辑目标或预算、补充消息失败都会撤销排队。切换会话不影响已接受的排队；
后台重启则取消排队并提示重新确认，不在启动时静默续跑。
输入的插件和上下文准备阶段也算处理中；准备失败时不会越过这条补充启动目标。
回答目标提问后若排队启动失败，会恢复提问和已填答案，用户可检查后再次确认，已增加的额度不会重复增加。

当前不提供：

- 站点
- 独立应用和文件聊天搜索（没有稳定数据源前不展示）

## 主要文件

| 文件 | 职责 |
| --- | --- |
| `composer.tsx` | Composer 外壳、底部控制区、`+` 入口和 Context Picker 数据组装 |
| `rich-prompt-input.tsx` | Lexical 编辑器、结构化节点、触发器、选择和光标处理 |
| `composer-picker.tsx` | Picker 列表、搜索、键盘导航、图标和选择回调 |
| `context-picker.tsx` | `@` 和 `+` 共用的列表，持有本次打开时的历史或观察用途 |
| `composer-trigger.ts` | `/`、`$`、`@` 的 token 边界识别 |
| `skill-mention-node.tsx` | Skill 的 Lexical 原子节点 |
| `resource-mention-node.tsx` | 文件/资源/历史会话上下文的 Lexical 原子节点 |
| `composer-attachments.tsx` | 待发送附件的预览、进度、取消、重试和移除 |
| `composer-browser-annotations.tsx` | 待发送批注包入口、悬停或点击展开、编辑和移除 |
| `composer-file-input.ts` | 拖拽、粘贴和文件输入解析 |
| `context-usage-control.tsx` | 当前上下文用量入口 |
| `goal-banner.tsx` | 当前目标状态、详情、暂停/继续和取消入口 |
| `../../../../stores/desktop-session/goal-actions.ts` | 按会话隔离的目标草稿、请求和状态同步 |

图片打开时，`ComposerAttachments` 才从本输入框的附件收集已就绪图片快照，保留 `draftId`，以显式传入的 `composerScope` 隔离主聊天、新聊天和侧聊。打开流程复用图片查看器；没有作用域时只读打开单张，不从控件 ID 推断归属。侧聊额外携带现有目标的有效性检查，销毁或切换目标后旧快照不能重建旧草稿。

`ComposerBrowserAnnotations` 接收当前输入草稿中的批注，只显示批注数量、元素标签、目标和意见。悬停、聚焦或点击入口会展开输入框上方的列表；点击编辑后，浮层切换为当前元素的独立编辑视图，正文使用全宽输入框，底部显示字数、取消和保存。保存按钮或 Ctrl / ⌘ + Enter 提交修改，取消和 Escape 丢弃本次修改并返回列表，再按 Escape 关闭列表。展开状态与未保存意见由组件持有，关闭浮层时清除编辑草稿；保存、逐条删除和清空通过回调交给草稿持有方处理。禁用时仍可查看批注，但不能修改。这些操作不提交消息，空包不显示入口。

## 数据模型

编辑器状态使用 `ComposerDocument`：

```ts
interface ComposerDocument {
  version: 1
  items: SessionUserInputItem[]
}
```

输入项包括文本、Skill、资源引用、历史对话、插件及插件 Agent。规范数据定义位于 `packages/domain-contracts/src/inputs/items.ts`，`packages/protocol/src/session/session-input-items.ts` 将其作为通信数据公开。这里不复制整份联合类型，新增输入项时同步核对编辑器节点、发送与服务端校验。

## `@` 与 `+` 数据流

```text
键入 @ / 点击 +
        ↓
Context Picker
        ↓
文件 ─────→ 现有附件选择和上传链路
计划模式 ─→ 更新 workMode，保留 approvalMode
插件 ─────→ 插入 plugin capability item
历史对话 ─→ 插入 conversation context item
观察进度 ─→ 在首个文本项写入 observe-session 指令与换行
        ↓
ComposerDocument
        ↓
发送 SessionUserInputItem[]
```

键入 `@查询词` 后选择历史对话时，编辑器会用结构化节点替换 `@查询词`，保留其前后正文并把光标放回节点后。点击 `+` 不向正文插入 `@`。

已经保存的普通主会话可以在 `@` 或 `+` 列表末尾切换到「观察进度」。切换时保留当前标题搜索词，关闭列表后重新打开默认使用历史引用。观察列表排除当前会话、临时会话、子会话、渠道会话、关闭中及已归档会话。候选显示工作目录和状态，按等你处理、执行中、其他排列，同一组按最近活动更新时间排序。后台在发送时重新核实来源与目标资格。

点选观察目标只改当前草稿，在最前面写入 `observe-session <会话 ID>` 和换行，已有合法指令时替换目标。一次撤销即可恢复原草稿，正文、结构化引用和附件仍可继续编辑。指令存在时消息走排队发送；删除后由常规发送规则决定。目标模式、临时会话和子会话的输入框没有观察入口。

## 历史对话引用

历史对话引用只保存：

- `kind: "conversation"`
- 会话稳定 ID
- 展示名称

客户端不携带历史消息正文。服务端收到引用后：

1. 拒绝引用当前会话。
2. 根据 ID 读取会话。
3. 拒绝不存在或已归档的会话。
4. 读取用户和助手文本消息。
5. 将内容限制在 12,000 字符以内。
6. 作为只读参考上下文放在当前用户输入前。

历史对话不会被合并到当前会话，也不会改变当前导航位置。

## 附件不变量

Context Picker 不替换附件系统。以下能力必须保持：

- 拖拽文件到 Composer。
- 从剪贴板粘贴文件或图片。
- 上传进度、取消、重试和移除。
- 发送失败后保留草稿和附件。
- 新会话创建成功后原子迁移草稿。

`+` 选择“文件和文件夹”最终仍调用已有 `onPickFiles`，因此附件存储、校验和发送路径不变。

## 命令与 Skill

- 首字符 `/` 可以执行要求空 Composer 的命令，例如 `/compact`。
- 在普通聊天的空草稿输入 `/`，选择「收尾验收」会填入 `/check `。在同一行补上检查命令，按 Shift + Enter 换行写任务，再发送。会话忙时，验收任务会排队单独运行。
- 中间位置 `/` 不显示只能独立执行的命令。
- `$` 在任意合法 token 边界打开 Skill 列表。
- Skill 选择结果是原子节点，复制和粘贴时保留结构化内容。
- Skill 路径必须由服务端目录再次校验，客户端值不能直接用于读取文件。

## 输入法与键盘

- Picker 支持 ArrowUp、ArrowDown、Enter、Tab 和 Escape。
- IME composition 期间 Enter 由输入法处理，不发送消息。
- 引用历史或插入 Skill 时保持原有段落，观察指令单独占用首行。
- `//`、`$$`、URL 中的 `/` 等内容不能误触发菜单。

## 系统状态

Composer 触发的系统操作通过 metadata presentation 展示，不作为普通模型消息：

- 模型切换
- 正在压缩上下文
- 已压缩上下文
- 上下文压缩失败

对应消息在服务端 transcript 转换时会被排除，避免污染模型上下文。

## 测试

主要测试位置：

- `composer/__test__/composer-trigger.test.ts`
- `composer/__test__/composer-picker.test.tsx`
- `composer/__test__/rich-prompt-input.interaction.test.tsx`
- `composer/__test__/composer.attach-button.test.ts`
- `composer/__test__/composer-attachment-preview.test.ts`
- `composer/__test__/composer-browser-annotations.test.tsx`
- `packages/protocol/src/session/__test__/session-input-items.test.ts`
- `packages/server/src/application/session/interactions/__test__/session-input-materializer.test.ts`

运行相关测试：

```powershell
pnpm --filter @vykor/protocol test
pnpm --filter @vykor/server test
pnpm --filter @vykor/desktop test
```

类型检查：

```powershell
pnpm exec tsc --noEmit -p packages/protocol/tsconfig.json
pnpm exec tsc --noEmit -p packages/server/tsconfig.json
pnpm exec tsc --noEmit -p apps/desktop/tsconfig.json
```

## 目录归类约定

同一次输入交互所需的组件和插件相邻；消息渲染和记录滚动不放入这里。

测试、测试辅助模块和基准测试放在同级 `__test__`。目录变动时同步维护入口和引用，完整规则见 [Desktop 协作约定](../../AGENTS.md)。

插件标签的图标从输入框当前插件列表提供。草稿只保存插件引用；恢复草稿和从插件详情跳转时，图标仍由 PluginMentionIcons 提供，不写入发送给服务端的输入。

## 附件反馈

附件卡片复用现有上传状态，用加载图标、圆形勾选和警示图标表示上传中、已就绪和异常，不再显示附件数量的汇总文字。文件卡片保留上传进度条，图片缩略图在右下角显示状态图标；图标提供可访问的状态名称，并支持减少动态效果。取消后可移除；上传失败可重试，来源失效时提示重新添加。图片预览读取或解码失败只重试预览，不重新上传、不阻止发送已就绪附件。

文件选择、拖放和粘贴的准备状态与错误由对应草稿持有，切换聊天后继续保留。准备阶段不额外显示文字提示，读取失败仍显示错误。准备完成前禁止发送；添加、失败、取消和移除都不清空正文。主聊天和侧聊共用 `addClipboardFiles`，直接上传浏览器提供的文件字节。结果不明时先核对原草稿，不自动重放。缩略图及图片查看器使用上传时捕获的原连接读取，草稿移除、授权失效或切换后不能借新连接接回旧资产。

## 输入、停止与窄窗口

输入法确认键同时检查原生 `isComposing` 和兼容键码 229，不能触发发送或选择候选菜单。禁用输入时同步 Lexical 的可编辑状态并关闭候选交互，键盘与粘贴不能绕过禁用；恢复后保留原草稿与编辑能力。

停止按钮读取现有停止操作：请求发出后显示“正在停止”并禁用重复点击，等对应运行的会话更新确认终态后结束。它与普通发送分别表示，不把停止显示成“正在发送”。工具栏空间不足时自动换行，保留模型、上下文和发送入口。

上下文用量面板只在组件内保存读取中和失败状态。显式打开及重试会接收 `refreshContextUsage` 的结果：成功写入为 true，读取失败或不可用为 false，同会话被后台刷新接替时等待最新结果，切会话后的旧请求不更新反馈。没有数据和读取失败分别展示，更新失败时保留上次快照，关闭面板后忽略迟到结果。

## 窄输入区与键盘操作

输入栏按 Composer 自身的容器宽度收缩，主聊天和侧聊共用相同规则；模型、发送/停止和添加上下文始终保留。权限与推理入口在窄区缩短为紧凑控件，原菜单与选中状态保持不变，完全访问和计划模式仍显示文字；极窄时允许换行，避免把发送按钮挤出输入区。当前未接入语音流程，不展示无响应按钮。

模型名截断后可通过聚焦入口及完整名称提示识别。模型支持的推理档位仍来自已有能力数据。

模型、推理、授权和新建聊天的项目/环境/分支菜单共用方向键与 Home/End 导航，跳过隐藏与不可用项；Enter/Space 仍由原按钮激活。搜索框保留光标编辑和输入法组合，Escape 关闭及焦点返回交由现有 Popover/Dialog 负责。完全访问仍须经过原确认弹窗，原始参数和草稿不因菜单操作改写。
