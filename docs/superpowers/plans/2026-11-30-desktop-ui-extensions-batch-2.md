# 桌面 UI 扩展第二批实施计划

> 已实施，2026-11-30。Windows 桌面真实会话验收通过。[设计说明](../specs/2026-10-28-desktop-ui-extensions-design.md)第 5–8 节、第 11–15 节。

**交付目标**　用户安装一个只读记录扩展后，可以从会话标签、右侧工具面板、会话头部或输入区打开它。批准摘要、正文能力后，页面可查看对应信息、定位原消息，并在用户确认后把文字追加到草稿。用户可以在设置里调整扩展偏好。

**实施前置**　执行本批前，先验收第一批的 `components.desktop`、贡献目录和精确资源读取。沿用 `sourceKey / pluginId / contributionId` 逻辑键和 Main 对位置、版本、包摘要、连接代次、窗口及能力的绑定。HTML 沿用第一批的隔离文档、独立 MessagePort、挂载容量与状态存储。[第一批计划](./2026-11-30-desktop-ui-extensions-batch-1.md)

**范围**　交付会话读取、会话标签、右侧工具面板、原生按钮和扩展设置。`main.page` 由独立批次接入。需要运行工具的页面继续走现有 MCP Apps，第二批验收只读记录与草稿预览。

## 现有入口与改动位置

| 现有入口 | 实施时的职责 |
| --- | --- |
| [`session-subscription-service.ts`](../../../apps/desktop/src/main/features/session/session-subscription-service.ts) | Main 的主会话订阅拥有当前会话、会话令牌、同步游标和重连状态。从同一个订阅提供有限读取所需的状态与轻量变动通知 |
| [`session-resource.ts`](../../../packages/client/src/resources/session/session-resource.ts) | 复用 `getState` 与当前同步链，按需调用当前连接的 `getMessagePart`。正文分页直接消耗当前已同步的消息与按消息归组的片段 |
| [`session-service.ts`](../../../apps/desktop/src/main/features/session/session-service.ts) | 沿用主会话资源的前后身份校验；扩展的会话读取放在第一批 Main 模块，通过受限入口取数据 |
| [`conversation-page.tsx`](../../../apps/desktop/src/renderer/src/components/desktop/conversation-page/conversation-page.tsx)、[`composer.tsx`](../../../apps/desktop/src/renderer/src/components/desktop/conversation-page/composer/composer.tsx) | 放置会话标签和原生按钮，复用草稿、输入区及原消息位置 |
| [`utility-panel.tsx`](../../../apps/desktop/src/renderer/src/components/desktop/layout/main-layout/utility-panel/utility-panel.tsx)、[`utility-panel-tabs.ts`](../../../apps/desktop/src/renderer/src/components/desktop/layout/main-layout/utility-panel/utility-panel-tabs.ts) | 接入一个扩展标签类型，复用右侧面板打开、激活及关闭入口 |
| [`settings-content.tsx`](../../../apps/desktop/src/renderer/src/components/desktop/settings-page/settings-content.tsx)、[`plugin-settings-content.tsx`](../../../apps/desktop/src/renderer/src/components/desktop/settings-page/plugins/plugin-settings-content.tsx) | 添加扩展设置分组，复用安装预览里的能力展示和现有控件 |

## 本批使用的声明

- 根清单 `permissions.desktop` 和条目的 `capabilities` 使用同一组能力名。`session.readSummary` 批准摘要，`session.readContent` 批准分页正文和工具详情，`navigation.revealMessage` 还须有正文能力，`composer.insert` 每次写草稿都要用户选择。`session.subscribe` 按获准的读取范围发通知。
- 一个会话或右侧面板条目使用第一批的 `id`、`title`、`html`，以及自己的 `capabilities`。全局浮窗要跟随会话时写 `followSession: true`，并明确声明读取能力。
- 会话头部和输入区按钮条目使用 `{ id, title, icon, targetId }`，`targetId` 必须指同插件在 `conversation.view` 或 `tools.panel` 下的条目。共享同一 HTML 的两个位置仍各有 ID。
- 顶层 `settings` 是字段列表。每项有 `id`、`title`、`type` 和 `default`。类型为 `boolean`、`text`、`number` 或 `enum`，枚举项另外列 `options` 字符串数组，默认值须在其中。Main 在声明、读取与保存时按相同字段格式校验。设置页另以 `settings.extension` 声明 HTML，共用这一份配置。

## 任务一　从已打开的会话读取有限字段

- [x] 在第一批贡献校验器和 SDK 增加本批位置与能力。`conversation.view` 和 `tools.panel` 绑定会话。会话摘要与正文是分别批准的能力，视图只能使用自己的声明与当前安装批准的交集。`navigation.revealMessage` 至少需要正文能力。`composer.insert` 继续受其单独声明和用户确认约束。给目录和安装预览补能力名称及中文说明。
- [x] 由 Main 根据当前窗口主会话、连接代次与挂载绑定决定读取对象。`readSummary`、`readMessages`、`readTool`、`subscribe` 均无页面指定会话的参数。每次请求开始和返回前复核会话令牌、上下文代次、挂载身份与当前批准，变动时取消旧请求并丢弃迟到结果。只有主会话已确认打开且当前可见时才建立数据访问，辅助会话令牌不能扩展范围。
- [x] 让 Main 主会话同步流程在打开时把既有 `snapshot.state` 引用交给受限读取口，收到实时更新后使用同一连接的 `latestState`。扩展在打开后第一条事件前也能分页，无需等待实时泵，也无需复制会话状态。事件变更只取上游游标和失效类型。覆盖初始快照、常规更新、片段增量及重连。`onOwnerSnapshot` 已服务现有 Apps，在片段增量分支不会触发，保留其已有用途。新通知从现有同步入口聚合，按窗口与当前会话以 200ms 合并，再向有权限的可见实例发有限失效通知。最后一个实例退出即取消监听和计时。重连完成从现有恢复快照取得新游标。
- [x] 在 Main 做结果字段白名单。摘要只返回标题、运行状态、必要计数、时间与同步游标。正文按升序消息序号分页，默认 50、最大 100，用绑定当前代次的分页游标定位下一页。同步事件游标独立用于失效通知。对该页按已有消息分组取用户或助手的可见正文，只读所需片段。跳过内部记录、系统提示词、推理、任意元数据、审批、附件字节和应用私有数据。控制输出体量，单项过大明确标注摘要或截断。任何会话内容字段都不得藏在无读权限的 `context`、错误或通知里。
- [x] `readTool({ messageId, partId })` 只定位已绑定会话的工具调用或结果记录。从同步数据核对所属消息、记录类型与可见性，再走 `getMessagePart` 精确读取获准正文，返回前复核三个身份、记录有效性和当前绑定。正文只通过该方法给出所需字段，消息列表可提供非正文的工具定位信息。只投影获准且用户可见的工具名称、状态、输入和输出，应用现有公开结果过滤及体量限制。宿主凭据和私有元数据不参与投影，用户正文里原本可见的文本按其授权范围返回。
- [x] 定向覆盖未批准正文、跨来源重用游标、伪造会话/消息/片段、同名 ID、长会话连续分页、片段更新、双视图复用单一上游连接，以及在会话切换、停用、撤销和连接替换后才返回的 IPC 结果。断线后撤下数据访问，重连先核实新绑定再补读。测试直接断言返回对象和通知字段以检查遗漏的敏感内容。

## 任务二　接入视图、按钮与宿主操作

- [x] 在会话正文入口放一个宿主标签条，保留内置「对话」。在当前窗口内按会话保留选中标签，插件标签只在首次打开时取离线 HTML 并创建实例。右侧工具面板增加扩展标签项，通过同一挂载器打开与关闭，沿用现有会话分组、面板操作、焦点与键盘反馈。两个位置使用自己的贡献身份和用户偏好，关闭、停用或卸载后回到已有可用入口。
- [x] 会话标签和工具面板打开时固定原会话，切走就隐藏并清除页面数据能力，保留实例与自身状态。返回同一连接、同一会话时复核后恢复访问。明确声明跟随的浮窗在会话页切换时先清空再核实新上下文。离开会话界面时返回空，即使 Main 仍保留主会话订阅。Main 从当前主会话令牌获取实际对象，Renderer 只上报可信界面是否处于会话页。窗口关闭或身份失效时释放，达到容量时拒绝新挂载并保留已打开的视图。
- [x] `conversation.header.actions` 和 `composer.actions` 从目录渲染宿主原生按钮，用现有图标与菜单。按钮只接受同插件内明确声明的目标贡献，导入时验证目标，点击时按当前窗口、会话和批准重新验证后走与标签共用的打开路径。入口过长时折入扩展菜单。现有输入、发送、模式切换和发起审批保留现有入口。
- [x] `navigation.revealMessage({ messageId })` 由 Main 确认消息属于绑定会话并可显示。Main 把已经核验的一次定位请求交给宿主后再切回「对话」，隐去原标签不取消已派发的宿主操作。宿主在滚动前复核窗口当前会话，通过 [`conversation-scroll-state.ts`](../../../apps/desktop/src/renderer/src/components/desktop/conversation-page/transcript/conversation-scroll-state.ts) 的 `scrollToMessage` 处理虚拟列表定位。核对实际定位结果后返回，消息缺失、窗口已换会话或定位失败时报告失败。旧标签挂载已经失效时，宿主丢弃向它发送的应答。
- [x] `composer.insert({ text })` 进入现有对话界面的宿主预览。确认时复核原会话、挂载和草稿可写性，并读取当前编辑器草稿后追加文本。复用现有 draft document 状态，保留原文字、结构化引用和附件。取消、草稿目标切换、关闭或权限撤回均不插入。结果在草稿实际写入后返回，页面无法请求发送。
- [x] 在设置现有路由下增加「扩展设置」分组。布尔、文本、数字与枚举用现有控件，其 schema 和键来自贡献。`settings.extension` 可打开同一隔离宿主中的自定义设置视图，挂载为窗口作用域，默认没有会话身份。Main 沿用第一批偏好存储，插件设置按来源和插件保存。会话视图的 `state.read/write` 在第一批贡献键下再加宿主绑定的会话 ID，保存失败保留原值。设置页和插件详情可共用打开同一配置页的入口。

## 任务三　从真实安装入口验收

- [x] 一个离线「会话记录」参考扩展同时声明 `conversation.view`、`tools.panel`、两个按钮和扩展设置，共用一个页面构建文件。页面显示摘要和分页记录，可展开单个工具的获准详情、定位消息、请求追加草稿。样例放在现有 `examples/plugins/`，补同目录 README。开发 Skill 的只读视图示例引用它并说明两项读取能力、定位与草稿操作的各自授权以及旧游标失效，列出按现有命令实装、重开和停用的步骤。
- [x] 在第一批新增的 `apps/desktop/tests/plugin-apps-electron/desktop-extensions-check.ts` 生产主窗口验收中加入这一个扩展。准备两个无需模型的会话、超过 100 条可见记录和可延迟的详情返回。经真实安装预览批准能力，由生产入口打开标签、工具面板与按钮。在首条实时更新前分页，确认同一会话只走已有订阅。切换到第二个会话后再释放旧查询，旧正文不出现在页面。切回原会话只恢复它的筛选状态。从设置页检查跟随浮窗的上下文为空。定位请求在切回对话后到达原消息，切会话期间的迟到请求不改变新聊天。撤回正文批准后入口只能进行获准操作。关闭后验证 frame、监听器和定时已释放。用原 Apps 用例核对工具调用权限、iframe 来源和草稿关闭交互。
- [x] 把 Main 的薄读取和访问边界测试放入第一批扩展分类的 `__test__/session-access.test.ts`，生产 UI 接入集成用例放在会话页的 `__test__/conversation-page.desktop-extensions.test.tsx`。实现前先用用例确认功能缺失，再落实每阶段改动并重跑。注册、读取与返回路径覆盖同一套守卫。

### 定向检查

```powershell
pnpm --filter @vykor/desktop exec vitest run session-access.test.ts conversation-page.desktop-extensions.test.tsx session-subscription-service.coalescing.test.ts session-subscription-service.owner-lifecycle.test.ts utility-panel-plugin-apps.test.tsx plugin-app-service.test.ts
pnpm --filter @vykor/desktop typecheck
pnpm --filter @vykor/plugin-contracts check-types
pnpm --filter @vykor/plugins check-types
pnpm --filter @vykor/desktop test:plugin-apps-electron
pnpm check:architecture
pnpm check-docs
git diff --check
```

`check:architecture` 已包含 `check:retired-ui`。Electron 命令沿用现有 MCP Apps 回归，同时执行第一批验收入口中新增的记录样例，实际覆盖生产 Main、preload、宿主框架和 SDK。无需截图或模型网络。

## 完成交接

- [x] 记录有效的权限组合、中文拒绝提示、分页边界、会话切换及撤销结果，以及实际运行的检查。完成本批后，从正常会话和设置入口能使用参考扩展，现有 Apps 可按原流程打开并执行。侧栏工作台可独立沿用第一批挂载器。本批新增的会话权限仅由声明且获准的视图取得。

## 实施与验收记录

### 从桌面使用

从「插件 → 添加 → 导入插件包」安装[会话记录助手](../../../examples/plugins/session-records/README.md)。会话摘要、正文、定位原消息和预览追加草稿可以逐项选择。仅批准摘要时仍可打开视图。正文和定位必须同时批准才能跳回原消息。草稿预览确认后才写入，用户自行发送。

- 在已有会话的头部点「打开会话记录」，或选择「会话记录」标签。输入区的「打开记录面板」进入当前会话的右侧面板。两个入口使用同一份离线 HTML，按所属会话、视图分别保存筛选条件。
- 「设置 → 扩展设置」提供声明过的布尔、文本、数字和枚举字段，也能打开插件自己的设置页。两处读写同一份插件设置。
- 「设置 → 外观」可打开示例的「当前会话摘要」浮窗。返回会话后跟随当前聊天，离开会话页后显示「当前没有打开的会话」。[完整声明](../../../examples/plugins/session-records/.vykor-plugin/plugin.json)

### 主进程核验与异常路径

主进程从正式主会话订阅取得打开时的快照，收到后续事件时换成最新状态。视图共享该订阅。摘要和正文分开核权，消息按序号分页，默认 50 条、单次最多 100 条。工具正文按消息和片段标识单独读取，同步游标只用于通知变更。会话、连接、可见性或授权变化会使旧分页游标和在途操作失效。隐藏输入、推理、附件字节和工具私有字段不会进入结果。[会话字段和边界测试](../../../apps/desktop/src/main/features/desktop-extensions/__test__/session-access.test.ts)

确认预览时主进程再次核实原会话、授权与一次性操作标识，桌面从当前编辑器读取草稿后追加。切换目标、取消、关闭或者撤权都会终止待确认操作。定位原消息则在对话恢复后检查它是否确实进入了可见区域。[会话视图集成测试](../../../apps/desktop/src/renderer/src/components/desktop/conversation-page/__test__/conversation-page.desktop-extensions.test.tsx)

### Windows 桌面验收结果

- 从真实主窗口导入 ZIP，在安装预览中分别勾选四项可选权限，再从已有会话打开记录标签与右侧面板。验收脚本只替原生文件选择框指定临时 ZIP，数据库预先放入两个离线会话，消息和工具详情均经正式会话接口读取。
- 第一段会话有 105 条消息。打开后依次得到 50、50、5 条，只使用一次该会话的上游事件订阅。工具详情呈现公开结果，列表和详情未出现准备好的隐藏推理和私有字段。定位操作确实让目标消息进入对话滚动区域。
- 草稿已有文字。取消引用后内容保持原样，确认后同时保留原文和引用。结构化引用、预览期间目标切换及编辑器变为只读的情况另由组件测试验证。
- 在第一个会话发起工具详情请求，把真实后台响应暂缓交付，切换到第二个会话后再释放。两个页面未串入旧结果。返回第一个会话仍是原来的子页面，也保留了它的筛选。进入设置后跟随浮窗显示空上下文。切回会话后显示新摘要。自定义设置保存的行间距能在原生设置控件读回。
- 通过同版本插件包只保留摘要授权，当前和先前隐藏的会话标签均清除正文。再次进入仍可读各自的摘要。关闭标签后核实真实子页面销毁，停用插件后会话视图、面板和浮窗一并移除。
- 在升级插件时同时撤回正文权限，桌面销毁当前会话和后台会话的旧页面。等新目录就绪后，从两个会话分别点击「重新打开页面」，冬天的记录显示 2 条消息的摘要，春天的记录显示 105 条消息的摘要，两页均提示正文未获授权。
- 审核修正了隐藏标签在撤权后的重新挂载、预览期间草稿变为只读、工具查询取消与迟到响应，以及自定义设置视图关闭。例子也改为在沙箱中使用普通按钮保存配置。
- 会话权限、主会话同步、安装批准和桌面组件定向测试通过，相关包与桌面类型检查通过。原 MCP Apps Electron 回归以及第一批的安装和重启场景通过。本批最终在同一份桌面构建上单独重跑通过。完整场景见[真实会话用例](../../../apps/desktop/tests/plugin-apps-electron/session-records-check.ts)，可从仓库根目录运行 `pnpm --filter @vykor/desktop test:desktop-extensions-electron`。
