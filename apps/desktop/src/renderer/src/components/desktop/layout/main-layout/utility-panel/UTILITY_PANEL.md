# 右侧工具面板状态说明

本文说明桌面端右侧工具面板（Utility Panel）的状态边界、会话切换流程和持久化位置。修改面板行为前，应先确认变化属于视图状态、运行时状态还是具体工具自身的状态。

## 设计目标

右侧面板遵守以下约束：

1. 每个会话拥有独立的面板实例和状态，不能按项目共用。
2. 对话起始页也拥有一个临时的草稿实例；从起始页创建新会话时，该实例迁移给新会话。
3. 切换到已有会话时只恢复该会话自己的状态，不能迁移当前实例。
4. 关闭全部终端标签后，旧标签不能在下一次新建终端时重新出现。
5. Panel 的展开、最大化和尺寸状态可以跨应用重启恢复；终端和浏览器等运行时对象只在当前 renderer 生命周期中保留。

## 范围标识

`utilityPanelScopeId` 生成面板范围：

```text
有活动会话：session:<sessionId>
没有活动会话：draft:<projectId>
未选择项目：draft:outside-project
```

项目只参与草稿范围的生成。正式会话始终使用 session ID，因此同一个项目里的多个会话不会共享面板。

## 文件职责

面板实现集中在 `layout/main-layout/utility-panel/`。`index.ts` 是对外入口；`MainLayout` 和标题栏只从这里引用面板组件、controller 和 `UtilityToolRequest`。

### `../main-layout.tsx`

页面组合层。它创建 `react-resizable-panels` 的引用，将当前会话和引用传给 controller，并把 controller 返回的状态传给 `UtilityPanel`。

这里不保存会话级面板状态，也不直接读写 `localStorage`。

### `use-utility-panel-controller.ts`

面板的入口控制器，负责：

- 计算当前 scope。
- 识别“草稿创建为新会话”的迁移场景。
- 恢复和保存展开、最大化及尺寸状态。
- 将声明式状态同步给 `react-resizable-panels` 的命令式 API。
- 将打开文件、打开终端和打开工具请求绑定到发起请求时的 scope。

`MainLayout`、标题栏快捷操作和对话消息中的文件/终端入口都应调用 controller 暴露的方法，不应绕过 controller 直接修改 Panel。

### `utility-panel-repository.ts`

唯一的面板缓存和持久化入口。它隐藏数据实际存放在哪里，对外提供读取、写入、patch 和 scope 迁移。

目前数据位置如下：

| 数据                                         | 位置              | 生命周期     |
| -------------------------------------------- | ----------------- | ------------ |
| 展开、最大化、尺寸                           | `localStorage`    | 跨应用重启   |
| 已打开文件路径                               | `localStorage`    | 跨应用重启   |
| 工具标签、浏览器标签、文件预览、终端标签描述 | renderer 内存 Map | 当前应用进程 |

继续增加可恢复状态时，应先扩展 repository，而不是在组件中新增 `localStorage` 访问。

### `utility-panel-state.ts`

保存共享状态类型和无副作用的解析、范围判断函数。这里的函数不调用 React，也不操作 Panel DOM，便于直接进行单元测试。

### `use-utility-panel-runtime.ts`

管理一个 scope 内可缓存的工具标签快照。reducer 将以下字段作为同一个状态快照更新：

- 工具标签和浏览器标签。
- 文件预览标签、当前文件和加载中文件。
- 当前激活的工具标签。
- 终端工具是否已经挂载。
- 文件/工具打开请求是否已经消费。

终端命令队列不进入该快照。它是发往 `TerminalTool` 的一次性命令，消费完成后立即删除。

### `use-utility-panel-close.ts`

唯一的标签关闭请求入口，管理单关、文件 Ctrl+W、关闭其他和关闭右侧。它只保留目标 ID、显式保留目标、确认阶段、错误、忙碌状态和界面实例标记；标签与文件快照仍由 runtime 持有，编辑草稿仍在 draft store，应用页面仍由 page manager 持有。

同一请求按以下顺序推进：文件确认与必要保存 → 侧聊确认与销毁 → 一次提交普通标签关闭 → 按原可见顺序逐个确认应用。每次异步返回都先检查原界面实例是否仍有效；会话或项目切换、离开后返回和卸载都会使旧请求失效，已经发出的外部操作仍可能完成。

- 保存失败不提交普通关闭；已经写盘的文件不回滚，其余标签与草稿保留。除非明确选择不保存，否则在整批文件处理结束、发出侧聊销毁前和普通关闭提交前重新读取所有目标草稿；即使开始时文件没有修改，等待侧聊确认或销毁期间的新编辑、正在保存的文件也会阻止后续推进并回到文件确认。已成功销毁的侧聊在同一请求内记录完成，重新保存或明确不保存后不会再次销毁，取消也不会恢复已销毁的侧聊。
- 侧聊销毁失败停留在原确认步骤，允许重试。普通关闭已经提交、侧聊已经销毁或应用已经关闭时，不做撤销。
- 应用失败保留当前与剩余 ID，用户可重试；取消结束整个请求，未处理的页面和草稿继续保留。复用原有逐个确认框。
- 请求存在期间不叠加第二批关闭；按钮忙碌保护和请求引用共同防止重复派发副作用。

普通标签关闭由 runtime reducer 的 `closeOrdinaryTabs` 动作一次计算 tabs、browserTabs、fileTabs、当前文件、加载中文件及当前标签。显式保留的应用仍可选中；默认回退只选择普通标签，不能显示后台应用。reducer 只计算状态；丢弃草稿、保存文件、终端命令与 repository 写入都在 reducer 之外执行。

### `utility-panel-tab-strip.tsx`

只负责标签条、右键菜单、“新建工具”菜单和面板右上角按钮的渲染。菜单开关属于临时视图状态，不应随会话缓存。

### `utility-panel-tabs.ts`

定义工具种类、标签数据结构、工具名称和图标等静态元数据，以及标题栏可请求打开的 `UtilityToolRequest`。该文件不导出 React 组件，避免视图组件同时承担共享配置职责。

### `utility-panel.tsx`

负责把工具标签模型连接到 Files、Terminal、Browser 和 Agents 等具体工具。它消费 controller 发来的请求，并通过 runtime reducer 更新当前 scope 的标签快照。

## 关键运行流程

### 打开已有会话

```text
desktop-session store 更新 activeSessionId
  -> controller 计算 session:<id>
  -> repository 读取该 scope 的视图状态
  -> controller 恢复展开/最大化/尺寸
  -> UtilityPanel 使用 scope + revision 作为实例 key
  -> runtime hook 读取该 scope 的内存快照
```

此流程不迁移前一个会话的任何状态。

### 从起始页创建新会话

```text
当前 scope 是 draft:<projectId>
  -> activeSessionId 从 null 变为一个“不在已知会话集合中”的 ID
  -> controller 判定为新建会话
  -> repository 将草稿视图、文件标签和运行时快照迁移到 session:<id>
  -> instance revision 增加，UtilityPanel 在迁移后重新挂载
```

revision 只用于保证迁移后的新 scope 读取已经移动完成的运行时快照。普通会话切换不依赖 revision。

### 打开文件、终端或工具

```text
调用 controller.openFile/openTerminal/openTool
  -> controller 先展开面板
  -> 请求记录发起时的 scope 和唯一 ID
  -> 仅相同 scope 的 UtilityPanel 能看到该请求
  -> UtilityPanel 消费请求并记录 handled request ID
```

因此在请求发出后立即切换会话，请求也不会被新会话误消费。

### 关闭终端标签

关闭动作先从 runtime reducer 的标签快照移除对应标签，再向 `TerminalTool` 发送一次性 `close` 命令。终端服务回报 session 删除时会再次执行幂等移除。

关闭最后一个标签后，`activeTabId` 置空。runtime repository 保存的是删除后的快照，因此后续点击“新建终端”不会恢复已经关闭的标签。

### 打开图片与加入批注

图片入口调用 `useImageViewer().openImage(source)`，由 MainLayout 里的 Provider 转发给 controller。controller 展开右侧面板并记录发起时的 scope，UtilityPanel 消费请求后创建或激活图片标签。图片标签沿用现有关闭、最大化、会话缓存和草稿迁移，不另建标签管理器。

`image-viewer/image-source.ts` 按图片来源确定读取方式：

- `attachment`：用 assetId 读取用户附件或生成图片，名称不参与去重。
- `generated` 和 `tool-read`：用原会话、消息和片段 ID 经 SDK 读取生成图和 Read 工具图片。Read 大图在原会话读取权失效后自动关掉标签。
- `file`：用路径区分项目图片，传入已经读取的字节，不把图片查看器接到文件树的加载逻辑上。文件面板直接复用 `ImageViewerPanel`，在当前文件标签中缩放、批注和加入聊天，不再先显示简单预览后点击新开图片标签。图片来源对象保持稳定，文件搜索等无关更新不重建查看器。
- `memory`：用生产者提供的稳定 id 区分字节图片，不要求项目路径或先上传。浏览器截图使用这一入口，同一张截图重复查看批注时保持相同 id。

浏览器地址栏右侧的截图按钮仅在当前页面可见且加载完成后启用，截取页面当前可见区域。每个浏览器标签只保留最新一张缩略图，支持删除、下载 PNG 和打开图片标签批注；不另建截图历史或自动上传。替换、删除或卸载浏览器时释放缩略图 URL；截图期间切换标签、隐藏面板或导航，忽略过期结果。

图片来源描述随当前 scope 的 `tabs` 存在 renderer 内存 Map 中；字节和 Blob URL 不写入 panel 的 localStorage。应用重启不恢复图片标签，批注草稿继续按图片内容摘要保存。内存图片生产者应为每次独立截图分配 id；若异步截图期间切换会话，生产者应取消或忽略原会话的结果。

只挂载当前激活且可见的图片查看器。切换标签、关闭面板或切换会话时释放图片与批注实例；再打开时从来源描述重建，并恢复已保存的批注。“加入聊天”只把原图、编号图和意见放进对应的聊天草稿，不关闭图片标签，也不发送消息。标签关闭后才完成的导出会被忽略。

Annotorious 3.9.3 的键盘监听通过 `patches/@annotorious__annotorious@3.9.3.patch` 限定到图片容器；查看器在自己的捕获阶段处理撤销和重做，避免左侧聊天输入触发图片撤销，也避免容器内一次按键撤销两步。升级依赖时应重新核对补丁并运行查看器快捷键测试。

## 持久化格式

### 编排观察

`workflows` 标签复用现有面板实例、展开和最大化行为。聊天中的 Workflow 摘要和面板共用 `WorkflowProvider`，它按当前会话读取 Jobs 的权威状态，不根据工具调用是否返回判断编排是否结束。

- 聊天摘要使用无外框的紧凑行：左侧展示状态与进度，右侧只保留一个主入口，失败时直接定位失败节点。原始调用通过独立圆形按钮按需展开，每条摘要的折叠控件与详情保持唯一关联。
- `SessionSubscriptionService` 从实时 `update.event` 记录 Workflow 事件版本，不能从客户端已清空的事件缓存推断版本。版本变化、重新连接、主动刷新和停止执行都会重新读取状态；运行中的编排另有低频补读。
- 主进程读取和取消前核对窗口当前拥有的会话；切换会话后丢弃旧请求的返回。旧取消请求完成后不能再刷新旧会话并干扰新请求。
- 普通列表显示最近 50 次运行；从旧聊天摘要打开时，可额外读取指定运行，仍校验所属会话。事件详情显示最近 200 条，明确提示截断，不返回事件中重复的完整结果。
- 运行数据保存在后台 SQLite。面板只保存当前进程内的选择状态；关闭标签不会取消编排。工具的完整参数和结果仍通过原有详情入口读取。
- 节点点击只改变观察位置。失败处理只加入所属会话的聊天草稿；停止整次编排走 JobCancel。未确认子任务停止时持续展示提示。计划编辑、暂停和失败续跑不属于一期。
- 默认打开「概览」，不自动选中第一个节点。顶部按未确认停止、等待用户处理、任务失败、需要合并、正常执行或完成显示当前重点；完成后先看返回文件与任务结果。零值计数不显示。
- 任务列表使用 Task Rows：主行展示任务、真实状态和已记录耗时，点击展开行内文件、等待原因和详情入口，再按需打开任务图中的节点详情；异常定位仍可直接打开对应节点。完成节点默认看产出，完整任务要求和原始返回正文按需展开。
- 直接引用已安装的 `src/components/primitives/TaskRows.tsx`，renderer 入口只转导出该组件。沿用其 Capsules 宽度、行高、圆角、阴影和状态胶囊；组件 CSS 只局部绑定项目主题，业务接入通过 `rows` 与 `renderDetails` 提供内容，禁止另写替代行布局。
- 主视图与节点详情复用 beUI Tabs 的 `icons="selected"` 模式，保留 Base UI 的键盘切换与标签关联。主内容列限制阅读宽度，文件行与任务行遵循现有主题的字号、间距和颜色。
- 未激活的 Tabs 面板立即设置 `hidden` 与 `display: none`，退出动画不能继续占位或把新面板挤到下方；`keepMounted` 仍可保留标签内的草稿状态。
- 图上的通用操作提示、文件路径说明和运行信息页脚已移除；返回来源消息使用顶部工具栏入口。Task Rows 参考组件的演示定时状态不接入业务，不加载它的全局基础样式。
- 「返回结果中的文件」仅提取任务返回文本中以内联代码标记的完整本地绝对文件路径，去重后调用现有文件查看器；这表示任务报告了该路径，不表示界面独立验证过文件。元数据记录的代码改动仍单独展示并可查看差异。
- 节点完整返回正文中的文件链接只作文字展示，不从 Markdown 安全处理后的链接反推执行目录；网页链接仍沿用现有安全规则。文件操作使用上方明确的完整路径入口，避免相对路径被误开到主项目。
- 任务图只对选中的失败或未确认停止节点标记下游，正常完成的依赖关系不画受影响虚线。少量节点按内容高度展示，保留缩放和键盘操作。


当前使用以下稳定存储键：

```text
vykor.desktop.utility-panel-states
vykor.desktop.file-tabs
```

不读取或迁移其他历史键。调整数据结构时直接更新当前解析规则，不通过在键名后追加版本号来保留旧格式。

解析函数会忽略非法条目。存储不可用、空间不足或隐私模式导致写入失败时，面板继续工作，只是不保证下次恢复。

## 修改时必须保持的规则

- 新增会话级字段时，以 scope 为第一层键。
- 不要使用 project ID 代替正式会话 ID。
- 不要在 `UtilityPanel`、工具组件或 `MainLayout` 中直接读写面板存储键。
- 依赖旧状态的更新使用 reducer action 或函数式 state update。
- scope 切换 effect 优先依赖 session ID、project ID 等基础值，不依赖完整 session 对象。
- 一次性请求必须带唯一 ID，并记录是否已经消费。
- 运行时实例不能序列化进 `localStorage`；只持久化重建实例所需的描述数据。

## 测试重点

`utility-panel-state.test.ts` 覆盖范围生成、草稿迁移、不同会话隔离、非法持久化数据和 runtime reducer。修改相关逻辑后，至少还应运行：

```powershell
pnpm --filter @vykor/desktop exec vitest run src/renderer/src/components/desktop/layout/main-layout/utility-panel/__test__ src/renderer/src/components/desktop/tools/side-chat/__test__/side-chat-panel.test.tsx
pnpm --filter @vykor/desktop typecheck:web
```

涉及终端标签生命周期时，还应运行完整 desktop 测试，确认关闭全部标签和重新创建终端的路径没有回退。
