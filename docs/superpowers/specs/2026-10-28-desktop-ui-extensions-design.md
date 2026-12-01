# 有限客户端 UI 扩展设计

> 第一批已接入起始页造型、全局浮窗、主题和应用内品牌。[第一批验收记录](../plans/2026-11-30-desktop-ui-extensions-batch-1.md)覆盖安装与重启。[第二批实施记录](../plans/2026-11-30-desktop-ui-extensions-batch-2.md#实施与验收记录)覆盖会话数据、视图、按钮和扩展设置。[第三批实施记录](../plans/2026-11-30-desktop-ui-extensions-batch-3.md)覆盖侧栏工作台。
> 初稿写于 2026-10-28，2026-11-30 补充源码核对。
> 本次核对 Vykor `efa0ff032` 和 DeepSeek Harness `841f76d3c5`（`v0.2.3-alpha.3`）。初稿参考 Vykor `1c55cd15` 和 DeepSeek Harness `ddefc45fbc`。
> 2026-12-01 的[会话输入框扩展方案](./2026-12-01-composer-slots.md)统一了输入框上方和工具栏左右的位置声明。本轮保留组件声明、代码和插槽，停用同页面 React 执行；`targetId` 入口继续打开隔离视图，组件隔离方案另行确认。

## 1. 目标与已确定需求

普通会话直连沿用这里的 Desktop 扩展入口。阶段 4A 已拆出可信窗口绑定，4B 已将贡献目录、资源和专用修订通知迁到普通限权 SDK；Main 的扩展会话数据订阅仍待后续迁移。[阶段 4B 实施记录](../plans/2026-12-01-desktop-daemon-direct-phase-4b.md)

用户可以通过扩展定制客户端外观，也可以增加新的功能界面。扩展有明确的接入位置、数据与动作接口；在自己的区域内可以自由组织布局和交互。

已确定的需求：

- 起始页角色支持名称、图片、动画、静态封面，也支持自定义脚本渲染；作者可以接入其他头像库或效果库。
- 起始页角色与独立桌面宠物是两项功能。当前共用 AoraAvatar 只是实现复用，不构成共用配置、资源模型或生命周期的要求。
- 支持主窗口内跨页面常驻的浮动 UI，进入对话、起始页、插件页和设置页都可见。
- 支持会话视图、右侧面板、对应的工具按钮和扩展设置。
- 外观贡献可覆盖配色、现有字体选择与应用内品牌资源。
- 会话轨迹只是用于检验设计的例子，本提案不安排实现轨迹业务功能。

本次“全局”指客户端主窗口。独立桌面窗口、系统级悬浮和修改程序安装图标不在此次范围内。

## 2. 推荐方向与取舍

推荐增加客户端贡献清单，沿用 Native Plugin 的包身份、安装、启用和不可变代码快照。静态外观资源由宿主渲染；起始页代码型视觉扩展和功能界面在隔离 iframe 中运行，通过有限的 Desktop SDK 与宿主通信。

最小方案包括起始页视觉位置与全局浮动位置。起始页位置同时支持资源型和代码型渲染，浮动位置承载跨页面小组件；增加会话读取后，再扩展到会话视图和结果检查。

| 方向 | 优点 | 对本项目的主要代价 | 判断 |
| --- | --- | --- | --- |
| 直接向主界面加载第三方 React 模块 | 与内置组件接入方式接近 | 第三方代码继承宿主页面可用权限，无法满足页面隔离边界 | 本轮停用；保留声明与资源，待确认隔离方案 |
| 所有内容继续套进现有会话 Apps | 复用现有完整调用链 | 纯客户端小组件被迫依赖会话、后台与业务操作生命周期 | 保留给现有业务 Apps |
| 客户端贡献与有限 SDK，共用隔离页面基础 | 窗口与会话归属清楚，界面内部自由 | 新增贡献定义、有限桥接和客户端宿主 | 推荐 |

本设计不新增通用依赖注入容器、插件服务树、任意事件总线或另一套 Agent 执行系统。SDK 只是浏览器调用封装，放入现有插件包，不单独新增 npm 包。

### 实施第一批之前的源码对照

| 需求 | 第一批实施前的支持情况 |
| --- | --- |
| 起始页视觉与桌面宠物 | 新对话页使用内置 AoraAvatar。独立宠物已有自己的窗口和偏好文件。起始页导入图片或动画、选择候选项和安装脚本渲染器仍待实现。[起始页](../../../apps/desktop/src/renderer/src/components/desktop/conversation-page/session/new-conversation-start.tsx) · [宠物窗口](../../../apps/desktop/src/main/features/pet/window.ts) · [宠物偏好](../../../apps/desktop/src/main/features/pet/pet-preferences.ts) |
| 跨页面浮动 UI | 主窗口根部已有 MCP Apps 页面管理器，页面由当前会话的右侧面板显示。通用浮动组件的挂载、拖动缩放和重启恢复仍待实现。[根路由](../../../apps/desktop/src/renderer/src/routes/__root.tsx) · [页面生命周期](../../../apps/desktop/src/renderer/src/components/desktop/shell/plugin-apps/README.md) |
| 会话视图、右侧面板、按钮和设置 | 插件已可通过 MCP Apps 在会话右侧打开交互页面，收起面板或切换会话会保留页面。独立会话标签、通用右侧面板、头部和输入区按钮、扩展设置仍缺少声明入口。[应用面板](../../../apps/desktop/src/renderer/src/components/desktop/shell/plugin-apps/README.md) · [应用声明](../../../packages/plugin-contracts/src/manifest/manifest.ts) |
| 从侧栏打开独立工作台 | 这是后续的桌面扩展位置。当前插件页面仍通过会话应用入口打开。 |
| 配色、字体和应用内品牌 | 用户可以在外观设置里修改配色和字体。`components.themes` 能通过清单校验，加载时标为未支持。插件品牌资源也没有接入点。[外观设置](../../../apps/desktop/src/renderer/src/components/appearance/appearance-settings.tsx) · [插件加载器](../../../packages/plugins/src/loading/load-native-plugin.ts) |

在上述基线中，根清单尚无 `components.desktop` 和 `permissions.desktop`。前三批随后接入了清单、贡献目录、指定资源读取和有限 SDK，现行接口见第 5、7、12 节。[清单校验](../../../packages/plugins/src/manifest/schema-v1.ts)

### 与 MCP Apps 现行约定的关系

当前插件说明把活页面统一到 MCP Apps，现有 AppBridge 也明确不接收私有协议。新需求需要补充这条产品分类：业务 Apps 继续使用官方协议；客户端贡献使用自己的有限 Desktop 接口。新接口不装到现有 AppBridge 中，不恢复已退役的页面清单和协议。

这是需要在实施时同步修改插件说明的设计决定。两者共用文档隔离和资源校验，不混用执行身份、权限和生命周期。

本次核对的项目依赖是 ext-apps 1.1.2。它已有资源读取和列表变化通知，但没有直接提供本设计所需的客户端会话状态订阅。不能把列表变化通知当作每个 token 的数据推送，也不应把本地配置操作伪装成模型工具执行。

## 3. 借鉴哪些现成机制

| 参考 | 采用的部分 | 不直接复制的部分 |
| --- | --- | --- |
| DeepSeek Harness | 具名界面位置、接口可查询、新增和替换明确区分、注册可清理 | Cordis 服务组合、全应用可替换、主页面中执行第三方组件 |
| VS Code | 清单声明视图和菜单入口，复杂内容使用隔离页面，通过消息调用宿主 | 完整 Extension Host、任意命令注册和条件表达式语言 |
| 当前 Vykor MCP Apps | 离线 HTML、真实 frame 身份校验、主题同步、导航限制和清理经验 | 会话 App 记录、工具 lease、发送模型消息与业务执行回执 |

现有 `PluginAppDocumentStore` 包含会话身份、页面限额与 App 生命周期，不能直接把会话字段改成可选来承载新需求。实施时只提取文档字节、frame 绑定和请求策略这些共用部分；原 App 策略继续由原适配器负责。

### DeepSeek Harness 新版核对

- 起始页新增 `conversation.hero.frame`。官方品牌包通过它在独立的新对话空白页绘制 Canvas 像素鲸鱼，原输入区仍由宿主管理。Vykor 的脚本渲染器可沿用这种按可见区域挂载、离开时释放资源的做法，资源导入和候选项选择仍按第 10 节设计。[像素鲸鱼注册](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-brand-official/src/client/index.ts#L17) · [渲染与清理](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-brand-official/src/client/home-whale/renderer.ts#L213)
- 根部 `shell.overlay`、会话视图和右栏标签浮出在旧基线里已有。新版新增只随 Chat 显示的会话面板，并让资源预览在右栏和浮窗间移动时保留标签身份和正文状态。Vykor 可参考根部浮层的挂载位置及右栏的拖动缩放交互，由主窗口宿主管理跨页面显示和布局恢复。[根部挂载](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-layout/src/client/AppFrame.tsx#L292) · [会话面板](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-session-panel/README.zh.md#L88) · [右栏浮窗](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/docs/subsystems/sidebar-right.zh.md#L88)
- 左栏、会话视图和右栏工具的「更多」菜单可以浏览或创建插件。同一个设置页面可从应用设置和插件详情打开。运行中的页面能接收声明过的配置字段变更，密钥留在宿主服务。Vykor 的插件页和扩展设置入口可以共用一份设置定义，由宿主保存，再按字段通知当前视图。[入口菜单](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-entry-customization/README.zh.md#L29) · [设置页复用](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-plugin-manager/README.zh.md#L106) · [配置同步](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/modules/README.zh.md#L50)
- 原有主题变量覆盖现在也支持替换指定的产品图标，加载前校验 SVG。Vykor 的主题与应用内品牌分别由用户显式选择，可参考限定资源范围和缺失时使用默认项的做法。[主题与图标](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/ui-theme/README.zh.md#L42)
- 脚本和样式隔离是可选实验。脚本运行在同源 iframe，模块共用主页面的 React 和 Cordis。Vykor 的第三方页面按第 8 节在隔离 iframe 中运行，每次访问宿主数据和动作时都要核验能力。[隔离实验](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/client/modules/README.zh.md#L94)

第三方插件 dsh-workbench 把左侧栏的一个入口与主区域的默认面板关联，工作台自己绘制顶部标签和设置。Vykor 的 `main.page` 将侧栏入口写在主区域页面的声明里，由宿主建立关联。一个工作台可以用同一份 HTML 管理内部标签和设置。[dsh-workbench 的宿主位置注册](https://github.com/wm-1688/dsh-workbench/blob/f5f1192b9b670cba0a6dbf05baa0ffd164e5a69e/lib/client.template.js#L10777-L10798) · [工作台内部标签与设置](https://github.com/wm-1688/dsh-workbench/blob/f5f1192b9b670cba0a6dbf05baa0ffd164e5a69e/lib/client.template.js#L9769-L9808)

## 4. 整体运行流程与负责人

下图与表格描述已接入的 Desktop 路径。独立 Web 的目标是由可信主页面直连 daemon，并为纯界面扩展提供同一套有限 SDK。插件页面只连接承载它的界面宿主。插件需要原生能力时，**daemon 定义能力接口、核对授权并派发请求，具体宿主提供实现**。对应的迁移阶段、示例和回退方式见[普通会话直连方案](./2026-11-30-desktop-daemon-direct-connection.md#有限-ui-扩展与原生能力)。

```text
Native Plugin 安装记录及不可变资源
              |
    Server 插件应用服务：校验并提供客户端贡献
              |
   @rzx/client.desktopExtensions：普通限权读取
              |
Desktop Main：核对目录、资源及已批准能力，绑定视图，保存偏好
              |
    主窗口根部的客户端扩展宿主
       /          |           \
外观资源渲染   页面接入位置   全局浮动外框
                  |            |
               隔离 iframe + Desktop SDK
                  |
       明确的数据查询、订阅与界面动作
```

| 状态 | 唯一负责人 |
| --- | --- |
| 插件身份、版本、启用、包权限和资源快照 | 现有插件安装记录与校验模块 |
| 当前连接下可用的客户端贡献 | Server 插件应用服务；Main 缓存读取结果 |
| 当前文档的挂载身份、资源来源、获批能力子集和连接代次 | Desktop Main 根据 daemon 的安装批准记录与真实窗口、会话复核 |
| 页面入口、浮窗位置、当前标签与可见性 | 主窗口扩展宿主 |
| 会话、运行、消息与工具事实 | 现有 daemon 与 Client 同步流程 |
| 扩展的筛选、缩放、表单草稿 | 扩展视图自身；需要保留时写入限定的视图状态 |
| 持久扩展偏好、浮窗布局和起始页视觉选择 | Desktop Main 的客户端配置文件；不读写独立宠物偏好 |

扩展不另存一份权威会话历史。Main 通过现有会话订阅服务或 Client Resource 读取获准内容，不允许页面指定任意 daemon 地址、认证凭据或本机路径。

Desktop 通过 Client 获取资源并核对摘要，不把安装记录中的绝对路径交给页面，也不假定包路径可在渲染环境读取。该设计不新增远程连接功能。

## 5. 包与客户端贡献清单

沿用 `.vykor-plugin/plugin.json`，其中 `components.desktop` 指向一份客户端贡献文件。一个插件最多声明一份此文件。Native 根清单沿用已有格式，客户端贡献文件独立使用版本 1。

纯界面插件无需声明 Node Tool、MCP Server 或 Node 运行引擎。一个包也可以同时携带客户端贡献与现有 Apps，两类声明分别校验。

### 贡献文件中的内容

| 字段 | 内容与约束 |
| --- | --- |
| `schemaVersion` | 客户端贡献格式版本，首版为 1 |
| `slots` | 以宿主开放的界面位置为键，每个值是该位置的贡献列表。视图、按钮、主题、品牌等按各自所在位置声明 |
| `settings` | 宿主可绘制的布尔、文本、数字、枚举设置。自定义设置页放在 `slots["settings.extension"]` |

有脚本的界面通过 `html` 指向构建好的单文件 HTML。脚本、样式和图片嵌入文件，安装时使用打包好的离线产物。头像库和效果库也可一起打包。品牌、主题和起始页的图片或动画由宿主读取和绘制。

`start.visual` 中的一项用 `image` 声明图片或动画，或用 `html` 声明渲染页面。两者选一，可加静态 `cover`。`shell.floating` 的项用 `html` 声明浮窗内容。`main.page` 也用 `html` 声明主区域页面，并通过 `navigation.position: "sidebar"` 请求宿主生成侧栏入口。页面标题和入口标题共用 `title`，`navigation.icon` 从宿主支持的图标里选择。

各位置共用以下约定。

| 信息 | 设计约定 |
| --- | --- |
| 身份 | 插件内唯一的 `id`，完整身份由宿主组合插件 ID 与贡献 ID |
| 位置 | 由 `slots` 的键决定。每个位置规定自己接收的字段和显示规则 |
| 数据归属 | `session` 或 `window`。会话标签绑定会话，示例中的起始页、浮窗和主区域页面默认绑在主窗口 |
| 显示生命周期 | 由位置决定；window 数据范围不代表跨页面常驻 |
| 能力 | 此视图需要的数据能力和允许使用的宿主动作 |
| 视图状态版本 | 保存筛选、草稿等数据时使用；不兼容版本不自动猜测转换 |
| 初始大小 | 浮动视图可以提供建议值，实际范围由宿主窗口决定 |

入口、图片和封面都必须留在插件包内。继续使用现有路径真实位置校验和内容摘要；清单中不保存批准结果、实例 ID 或用户布局。

未知位置、重复 ID、资源缺失、能力未声明和版本不支持都返回明确诊断。其他已有效的插件能力按现有组件降级规则处理。

### 完整声明示例

这个插件同时提供起始页图片和脚本候选、全局浮窗、侧栏工作台。以下路径都相对于插件包根目录。只需要工作台的插件可以参考[可安装的单页示例](../../../examples/plugins/sidebar-workbench/README.md)。

`.vykor-plugin/plugin.json`

```json
{
  "schemaVersion": 1,
  "id": "example.desktop-pack",
  "name": "desktop-pack",
  "version": "0.1.0",
  "components": {
    "desktop": "./ui/desktop.json"
  }
}
```

`ui/desktop.json`

```json
{
  "schemaVersion": 1,
  "slots": {
    "start.visual": [
      {
        "id": "sleeping-cat",
        "title": "睡觉的小猫",
        "image": "./ui/cat.webp",
        "cover": "./ui/cat-cover.png"
      },
      {
        "id": "pixel-fox",
        "title": "像素狐狸",
        "html": "./ui/fox.html"
      }
    ],
    "shell.floating": [
      {
        "id": "focus-timer",
        "title": "专注计时器",
        "html": "./ui/timer.html"
      }
    ],
    "main.page": [
      {
        "id": "workbench",
        "title": "创作工作台",
        "html": "./ui/workbench.html",
        "navigation": {
          "position": "sidebar",
          "icon": "layout-dashboard"
        }
      }
    ]
  }
}
```

- 起始页选择器列出小猫和狐狸。选小猫时由宿主显示动画，选狐狸时才在起始页运行 `fox.html`，离开起始页后释放。
- 从宿主的浮窗列表打开「专注计时器」，主窗口加载 `timer.html`。切页时保留实例，宿主用 `focus-timer` 找回用户保存的位置。
- 点击侧栏的「创作工作台」，主区域加载 `workbench.html`。页面内部的标签、设置和弹窗由工作台自己绘制。示例只声明界面入口，读写工作区或提交 Agent 任务需要另行通过已授权的后台能力。

## 6. 拟开放的接入位置

下列名字是拟采用的公开位置名，交付顺序见第 14 节。

| 位置 | 内容 | 规则 |
| --- | --- | --- |
| `start.visual` | 起始页视觉内容 | 用户选中一个资源或渲染器；可隐藏，始终有内置默认项 |
| `appearance.theme` | 颜色与现有字体选项 | 用户选中一个主题；个人颜色覆盖优先 |
| `shell.brand` | 应用内名称和标志 | 用户显式选择，不影响程序名称、安装图标和签名 |
| `conversation.view` | 对话并列视图 | 新增标签，不能以相同 ID 替换内置对话 |
| `tools.panel` | 右侧补充视图 | 独立标签，复用现有面板打开和关闭交互 |
| `shell.floating` | 跨页面浮动视图 | 主窗口根部常驻，由用户明确打开或恢复 |
| `main.page` | 独立工作台 | 宿主根据页面上的 `navigation` 生成侧栏入口，点击后在主区域打开 |
| `conversation.header.actions` | 会话头部按钮 | 原生按钮，指向本插件已声明视图 |
| `composer.above` | 输入框上方 | 三个输入框位置均可用 `targetId` 打开隔离视图；`component` 声明保留，本轮不执行 |
| `composer.toolbar.left` | 输入框内工具栏左侧 | 位于左侧内置控件之后 |
| `composer.toolbar.right` | 输入框内工具栏右侧 | 位于模型选择器之前 |
| `settings.extension` | 扩展偏好或设置视图 | 位于扩展设置分组，不插入权限审批等核心设置 |

首版不开放已有 cell 的优先级遮蔽。唯一位置由用户选择，列表位置只接受新贡献。菜单过长时由宿主折叠到扩展菜单，不允许扩展自行调整其他按钮。

侧栏工作台在第三批独立接入。消息动作和专用工具结果呈现按需增加。

## 7. Desktop SDK：只开放具体用途

当前入口是 `@vykor/plugins/desktop-sdk` 的 `connectDesktopHost()`，供作者构建到离线 HTML 中。它通过消息端口访问承载此视图的宿主。表中列出已实现的方法。[SDK 导出](../../../packages/plugins/src/desktop-sdk.ts) · [宿主逐项校验](../../../apps/desktop/src/main/features/desktop-extensions/service.ts)

| 接口组 | 提供什么 | 限制 |
| --- | --- | --- |
| `host.describe` | 可用位置、方法、参数、SDK 版本和当前批准能力 | 返回说明，不执行操作 |
| `context.read/subscribe` | 主题、减少动态效果偏好和页面类别；适用视图还可获知会话是否活动 | 会话字段只给 `{ active: true }` 或 `null`。页面不会收到项目或会话 ID |
| `surface.read/subscribe` | 区域尺寸、像素比例、可见性和稳定的随机种子 | 指针交互由页面在自己的区域内处理 |
| `session.readSummary` | 当前绑定会话的运行状态、计数和摘要 | 需要会话摘要读取能力 |
| `session.readMessages` | 分页读取用户可见消息 | 需要正文读取能力；默认 50 条，每次最多 100 条 |
| `session.readTool` | 精确工具记录的获准详情 | 必须属于绑定会话；正文能力覆盖输入和输出 |
| `session.subscribe` | 通知已绑定内容发生变化，附游标 | 不向每个视图再建立独立的 daemon SSE |
| `view.open/close` | 按同插件的贡献 ID 打开获准的浮窗、工作台或与当前会话匹配的视图；在支持关闭的位置关闭自身 | 目标从当前目录核对，业务 App 另有入口 |
| `navigation.revealMessage` | 定位绑定会话的一条消息 | 校验记录归属，不能指定任意会话 |
| `composer.insert` | 将文本交给宿主预览，由用户选择插入草稿 | 不发送 Prompt，不直接覆盖当前草稿 |
| `state.read/write` | 当前视图的筛选条件、草稿等私有状态 | 按来源、插件版本和视图区分，固定会话视图还按会话区分 |
| `settings.read/write` | 同一来源下该插件声明的设置字段 | 多个视图共享；只允许 `settings.extension` 位置的页面写入 |

根清单通过 `permissions.desktop` 声明所需能力，安装时预览并批准。单个视图只能使用自身声明且安装已批准的子集。显示位置不会扩大数据权限。

起始页视觉默认只获得区域输入、主题和自身配置，资源型与代码型都不需要会话读取权限。主题资源与无会话数据的小组件也不申请会话读取权限。扩展不能通过此 SDK 调用任意 Tool、Shell、文件 API 或批准权限。

业务操作由用户经现有业务 App 入口，或由本轮已授权的 Agent 工具发起。`view.open` 只解析客户端贡献 ID。插件工具需要原生能力时，由 daemon 核对本次执行及宿主绑定，实际宿主核对目标、执行并回报。定位消息和经确认插入草稿由界面宿主完成。[插件执行授权](../../plugin-capability-invocation-design.md) · [浏览器能力接口](../../../packages/server/src/application/browser-tools/browser-host.ts)

### 查询、订阅与切换会话

会话视图在打开时固定原会话，离开后隐藏，返回时复用原实例。全局浮动视图归属窗口，可选择无会话数据，或跟随当前活动会话；在没有活动会话的页面，上下文明确返回空。

Main 为上下文分配代次。切换会话时结束旧数据订阅，发送新的上下文；旧代次的查询结果不能进入新视图。页面不能仅靠提交一个 session ID 获取其他会话。

主题和上下文变化及时通知。消息和工具变化在 200 毫秒内合并为失效通知，附当前同步位置。视图收到通知后重读所需数据。消息分页继续使用 `readMessages` 返回的 `nextCursor`，它只对当前挂载及会话有效。断流时暂停扩展会话读取，等当前授权和新快照确认后重新开始。[会话分页实现](../../../apps/desktop/src/main/features/desktop-extensions/session-access.ts) · [会话记录示例](../../../examples/plugins/session-records/records.ts)

首次读取使用现有 snapshot 和 cursor，后续跟随现有 Client 更新。大量正文按页读取，不把完整历史复制到每个浮窗。读取工具详情也按需发起。

## 8. 隔离页面与通信

第三方 HTML 使用 `sandbox="allow-scripts"` 的 iframe，禁止获得宿主同源身份、Electron preload、Node 和任意网络访问。继续使用已核对文档摘要和实际 frame 身份的文档服务。

SDK 与宿主使用专属 MessagePort（视图与宿主之间的消息通道）。宿主先核对实际子文档、资源摘要和一次性绑定，再交付端口。迁到 Web 时，每个标签和每次挂载分别绑定；子文档导航、替换或销毁后关闭旧端口并使在途请求失效。每次挂载仍需重新核验，与现有 AppBridge 分开。[当前文档绑定](../../../apps/desktop/src/main/features/plugin-apps/isolated-documents.ts)

每条消息只有协议版本、请求标识、方法与有限 JSON 参数。宿主绑定保存窗口、连接、插件版本、贡献 ID、能力和会话上下文；页面传入的身份不具有授权作用。

Main 只接受主窗口 mainFrame 发起的有限 IPC，并以宿主保存的挂载绑定复验请求。实际的会话数据与调用结果再经 Client 和原有服务取得。

SDK 按请求 ID 匹配应答，订阅返回取消函数，文档关闭时结束未完成的请求。宿主负责在文档、会话或权限变化时作废原绑定，并在异步结果返回前复核。页面收到超时或断开通知时不能据此重发业务动作。

隔离 iframe 限制 DOM 和能力访问，但不承诺能消除第三方 JavaScript 对渲染性能的全部影响。页面按需启动，隐藏时停止数据推送。现有 Apps 与新增视图共享每个主窗口 8 个页面的容量；文档继续使用已有 16 MiB 上限。新增视图达到限额时返回明确提示，不关闭用户已有页面。

## 9. 全局浮动 UI 的具体行为

浮动宿主挂在主窗口根部，与路由的 Outlet 并列。不能放在仅对话页生效的布局中；同一个根路由也承载宠物窗口，因此必须显式限定主窗口。

浮动外框由宿主提供拖动区、调整大小、收起和关闭。扩展只绘制框内内容。空白覆盖层不接收鼠标，打开浮窗默认不抢焦点。

| 用户动作或状态 | 结果 |
| --- | --- |
| 打开浮动视图 | 创建一个实例；重复打开定位已有实例 |
| 切换页面 | 实例保留，草稿和本地交互状态保持 |
| 收起 | 保留实例与状态，暂停会话数据订阅 |
| 展开 | 取得最新快照后恢复订阅 |
| 关闭 | 结束订阅与通道并移除 iframe，保留明确保存的偏好 |
| 窗口变小 | 把浮窗限制在可见范围内 |
| 应用重启 | 只恢复用户上次允许保持打开的浮窗 |
| 插件停用或卸载 | 移除入口与全部实例，已保存偏好保留 |
| 连接切换 | 原连接的数据访问立即停止，按新连接重新核对贡献目录 |

浮窗在普通页面之上，宿主菜单、权限确认和关键错误提示在浮窗之上。视觉样式、快捷键和减少动态效果遵循现有 Desktop 设计规则。

布局以客户端用户配置保存，键包含插件来源、插件身份和贡献 ID。本机来源键由 Main 按当前运行数据位置生成并持久化，不使用变化的端口或认证 token。切换数据位置不会复用另一份安装的私有状态。窗口实例 ID 只用于运行绑定，不作为跨重启偏好身份。

计时器这类无会话数据的组件可在后台短暂断线时保留本地交互。数据视图明确显示断线，禁止把缓存内容当作新结果。

## 10. 起始页视觉扩展的具体设计

### 与独立桌面宠物分开

起始页角色属于新对话页面的视觉区域。独立桌面宠物属于另一个窗口，拥有自己的选择、动作和窗口生命周期。当前两处都调用 AoraAvatar，并不要求未来继续使用同一个实现。

本方案只修改起始页的扩展接入方式。起始页选择、seed、配置与持久状态独立保存，不读取或修改独立宠物的偏好。也不把起始页代码自动加载到宠物窗口或全局浮窗。

### 资源型和代码型并列支持

| 形式 | 作者提供什么 | 谁负责绘制 |
| --- | --- | --- |
| 资源型 | 名称、`image` 指向的 PNG/WebP 图片或 GIF/动画 WebP、可选 `cover` | 宿主资源适配器 |
| 代码型 | 名称、`html` 指向的渲染文件、可选 `cover` 和配置。文件包含脚本与所用库 | 隔离页面中的作者逻辑 |
| 内置默认 | 当前 AoraAvatar 及默认参数 | 应用自带适配器，不作为第三方代码执行 |

代码型扩展可以输出 SVG、Canvas 或 WebGL 视觉内容，使用自己选取的头像库或效果库。库、脚本和依赖随插件构建产物交付，不要求作者遵循 Aora 的形状、表情或动画接口。

因此这项能力既能显示一个角色，也能显示抽象动画或其他起始页视觉效果。宿主不规定角色必须有什么部位、表情和动作。

### 资源型导入

1. 用户在设置的起始页视觉选择中导入图片或动画。
2. Main 校验文件类型与解码结果，沿用已有 sharp 生成静态 PNG 封面。
3. 把资源和封面复制到独立的起始页资源目录，以内容摘要命名。
4. 资源保存成功后，登记图片或动画候选并更新选择。

文件后续移动不影响已经复制的资源。失败时保留原选择，不留下半完成的当前项。

### 代码型安装与初始化

1. 用户安装扩展包，包在 `start.visual` 下声明一个带 `html` 的候选项。
2. 安装时校验资源、版本与所需能力，并把它登记到同一个起始页选择列表。
3. 起始页显示且用户选中该候选时，宿主直接读取该项的 `html`，在起始页区域启动隔离页面。
4. SDK 提供区域尺寸、像素比例、稳定 seed、用户配置、主题和减少动态效果偏好。
5. 作者在自己的文档内初始化头像或效果库，绘制并处理局部交互。

资源型直接导入与代码型插件安装是不同入口，不直接加载用户选择的任意脚本文件。代码型复用普通视图的加载、版本固定和有限 SDK，不新增一种脚本引擎。

### 渲染和交互的归属

| 内容 | 负责人 |
| --- | --- |
| 占位区域、实际大小、裁剪和页面排版 | 起始页宿主 |
| 角色生成、绘制、表情、动画与局部点击悬停反应 | 渲染器作者 |
| 当前主题、区域可见性、减少动态效果通知 | 宿主通过 SDK 提供 |
| 自己的随机种子与用户配置 | 起始页偏好；作者不依赖 Aora 的 name 参数 |
| 动画帧、定时器、监听器和图形资源 | 渲染器创建，离开或替换时清理 |

指针交互只覆盖扩展自己的区域。当前 SDK 没有主页面指针字段。

起始页渲染器只在其区域显示时运行。离开起始页、隐藏该区域、切换候选或停用插件时，结束旧实例并释放 iframe、动画帧、定时器与图形资源。它不会因为数据归属为 window 而变成跨页面常驻视图。

主窗口暂时隐藏时通知 renderer 暂停；资源型改用封面。减少动态效果开启时，renderer 可自行绘制静态效果；未提供该能力时，宿主显示其封面或内置静态默认。静态封面对 renderer 为可选，不能假定 sharp 能把脚本逻辑转成封面。

选择模式为内置默认、选定候选或隐藏。候选选择、seed 和明确保存的配置跨重启保留。运行故障显示封面或内置默认，并保留错误诊断，禁止无限重启。

## 11. 主题、按钮与设置

主题只接受宿主公布的变量名和有效颜色值，以及现有字体选项；不接收任意 CSS 选择器。最终效果按内置基础、用户选中的主题、用户个人覆盖依次计算。停用所选主题后恢复内置基础与个人覆盖。

应用内品牌与起始页视觉都是单选贡献，不采用插件优先级竞争。安装只增加候选项，不自动替换用户的当前选择。

工具栏按钮由宿主渲染，标题、图标和顺序来自清单；动作只定位本插件声明的界面。这样安装后即可发现入口，不必先启动一份脚本注册按钮。

「插件 → 已安装」是安装后的统一入口。只有一个工作台时可从列表直接打开。详情根据已启用的 slots 标出位置，提供工作台、浮窗及外观入口；需要会话的功能在对应会话位置使用。全局造型、主题与品牌由「设置 → 外观」选择。

插件偏好在已安装详情内展示，分为宿主绘制的简单字段与插件设置视图。字段按插件声明一次，目录在 `settingsByPlugin` 中按插件 ID 返回。同一插件的页面共用这些字段，只有设置页可通过 SDK 写入。视图自身状态、全局扩展偏好和会话业务记录分别存放。

## 12. 安装、加载、更新与停用

### 新增服务端读取入口

阶段 4B 为这两类读取增加了普通凭据授权，并提供只报告目录修订的专用 SSE。普通凭据使用目录里的修订号请求资源。Desktop 与普通浏览器共用公开 SDK，安装与授权管理沿用原入口。[阶段 4B 实施记录](../plans/2026-12-01-desktop-daemon-direct-phase-4b.md)

Desktop Main 使用当前可信窗口文档获授 `readDesktopExtensions` 的普通凭据，通过 `@rzx/client.desktopExtensions` 读取目录、资源和修订通知。独立 Web 的可信主页面使用同一公开 SDK 和同类授权。daemon 先核实安装来源、包摘要及已批准能力，再返回获准贡献；安装、卸载和修改授权继续由管理入口执行。读取失败或撤权时不回退到管理连接。工具执行入口另行核对本次授权，撤回工具权限不会自动撤回独立批准的显示能力。[公开读取 SDK](../../../packages/client/src/resources/extensions/desktop-extension-resource.ts) · [Desktop 限权读取接线](../../../apps/desktop/src/main/features/desktop-extensions/runtime.ts)

| 读取入口 | 参数和返回内容 |
| --- | --- |
| `desktopExtensions.catalog()`，对应 `GET /plugins/desktop` | SDK 请求并核对目录格式版本 2，返回目录修订号、获准贡献及设置定义；普通读取不返回管理诊断 |
| `desktopExtensions.readResource()`，对应 `GET /plugins/:id/desktop/resources/:resourceId` | 要求 `scope`、`revision`、`expectedPackageDigest` 及资源 ID；返回精确资源字节、MIME 和 SHA-256，宿主与目录资源摘要核对 |
| `desktopExtensions.subscribe()`，对应 `GET /plugins/desktop/revisions` | 先报告当前修订，再报告变化；断流立即暂停旧目录授权，重新核实目录后恢复 |

已批准能力不由目录字段自行授予。宿主挂载前核对 daemon 给出的安装批准结果，绑定使用已批准的实际子集。资源只按已声明 resourceId 读取，不接受页面提交相对文件路径。`component` 资源可以按相同规则读取字节；声明、显示授权和资源读取均不构成在可信主页面执行代码的权限，本轮宿主拒绝同页面组件挂载。

目录返回可公开描述、资源 ID 和摘要，不返回绝对安装路径。资源读取必须带已核对摘要；daemon 在异步读取结束后再次检查普通凭据、安装修订和启用状态，拒绝已撤销或身份不匹配的资源。Desktop 缓存字节只是副本，不成为安装状态的权威来源。

这些读取入口属于客户端与 daemon 的公开通信协议，接口变更同步更新 Client、Server 和协议版本。插件 iframe 不取得可信主页面的普通凭据，也不自行订阅 daemon；它沿用有限 SDK 的版本握手和专属消息通道，由宿主逐项核验能力、实际文档和当前挂载身份。

客户端偏好保存于 Main 管理的独立 JSON 文件，原子替换后再通知界面；保存失败不先显示成功。每个插件的当前版本共用 256 KiB 私有状态额度。新版从空状态开始，首次成功保存后替换上一版本状态。某个视图更改状态格式时，只替换该视图的状态。写入超限时返回错误并保留上次成功保存的内容。这里不保存密钥，也不创建数据库迁移。

### 客户端加载

客户端连接就绪后读取贡献目录。元数据注册入口与候选资源，HTML 直到视图首次打开才获取和运行；浮动视图只有用户明确打开或允许恢复时创建。

贡献可见性与安装批准有关，与当前 Prompt 的手动 @插件选择无关。是否允许某次 Agent 使用插件工具，继续由原运行能力范围决定。

### 开发者与 Agent 怎样生成扩展

复用插件页现有快速创建入口，增加浮动小组件、会话只读视图、起始页图片资源和起始页脚本渲染模板。模板携带 SDK 声明、构建方式和位置说明，使用现有校验与安装命令，不增加独立脚手架工具。

插件开发 Skill 说明清单和 SDK，Agent 用普通文件工具生成资源包，再通过现有 PluginInstall 安装归档。SDK 的 `host.describe` 用于页面内诊断与精确能力查询；静态作者文档从同一份接口定义生成，避免两份手抄 API。

安装与显示分别报告。导入成功不能代表浮窗已打开；实际打开失败应返回阶段和诊断。原型验收使用真实宿主，不用独立 HTML 模拟客户端。

### 更新

包安装沿用完整性检查和原子发布。已打开的视图固定原版本。主进程在核实包被替换后，把需要重载的页面标识随目录快照发送给界面。即使随后回退到原版本，旧页仍需用户确认后才能重新加载。窗口显示草稿丢失提示，确认后才换页。同一连接暂时无法读取目录时，工作台保留页面和草稿，并暂停宿主调用。新版同时撤回旧页获准的权限时，立即释放旧页面，已打开的会话标签由用户重新打开。

权限增加沿用现有安装预览。已挂载的页面只能缩小授权，新增能力须重新挂载。停用、卸载或撤权会终止相应访问。即使随后恢复了相同权限，旧修订发出的异步读取和待确认动作仍然失效。同源暂时读目录失败可保留工作台；更换已验证的连接实例则释放 `main.page`，同库也要从新目录重新打开。[目录与绑定回归](../../../apps/desktop/src/main/features/desktop-extensions/__test__/desktop-extensions.test.ts)

关闭视图和停用贡献不撤销已完成的业务操作。客户端 SDK 首版本身不提供业务副作用重试。

## 13. 模块接入与工作量

这是跨插件校验、服务端读取、Client、Electron Main 与 Renderer 的改动，预计超过 8 个代码文件。不能把它当作给一个组件增加参数。

下表列出现有落点，拟新增分类需要配套 README 和同级 `__test__/`。不在本设计阶段创建代码目录。

| 现有位置 | 实施时的职责 |
| --- | --- |
| `packages/plugin-contracts/src/manifest/` | 客户端贡献纯数据定义、能力名与校验 |
| `packages/plugins/src/manifest/`、`packages/plugins/src/components/` | 新字段、资源读取和组件诊断 |
| `packages/plugins/src/installation/` | 继续统一内容摘要、安装预览与批准 |
| `packages/plugins/src/` | 增加浏览器 SDK 子入口，避免引入新的 npm 包 |
| `packages/server/src/application/`、`packages/server/src/http/` | 插件目录和精确静态资源读取 |
| `packages/protocol/src/extensions/` | 客户端贡献目录与资源读取的通信数据 |
| `apps/desktop/src/main/features/plugin/` | 通过插件管理的 daemon 连接读取贡献，下载并核对资源，处理安装后的刷新 |
| `apps/desktop/src/main/features/plugin-apps/` | 提取共用的隔离文档基础，保留原 Apps 策略 |
| `apps/desktop/src/main/features/` | 增加客户端扩展与起始页资源管理分类，不接管独立宠物 |
| `apps/desktop/src/preload/`、`apps/desktop/src/shared/` | 有限 IPC 与可序列化数据 |
| `apps/desktop/src/renderer/src/components/desktop/shell/`、`apps/desktop/src/renderer/src/routes/__root.tsx` | 根部常驻宿主、实例与浮窗 |
| `apps/desktop/src/renderer/src/components/appearance/` | 主题、品牌和起始页视觉选择 |
| `apps/desktop/src/renderer/src/components/desktop/conversation-page/session/` | 起始页角色和会话视图入口 |

新增界面复用已有控件；确需新组件时按项目约定先查 beUI，并遵守 Desktop 设计规范。实现阶段由用户查看样式，不主动搭建截图预览。

## 14. 独立可交付的实施顺序

每批的文件落点、实施步骤和验收条件见对应计划。[第一批](../plans/2026-11-30-desktop-ui-extensions-batch-1.md) · [第二批](../plans/2026-11-30-desktop-ui-extensions-batch-2.md) · [第三批](../plans/2026-11-30-desktop-ui-extensions-batch-3.md)

### 第一批：资源贡献与全局浮动视图

完成清单、校验、目录与资源读取、Main 绑定、隔离页面和有限 SDK 基础。第一批同时交付起始页资源型与代码型视觉扩展，以及用户可打开、移动、收起的全局浮动视图。

基础 SDK 先提供接口说明、窗口上下文、区域输入、主题、视图打开关闭和自身状态保存，不提供会话正文。参考扩展采用本地计时器或便签；另用一个使用非 Aora 库或效果逻辑的起始页 renderer 验证可替换性，不用真实模型或外部账号。

这批完成后即可独立使用，不依赖会话分析功能。主题与品牌资源按同一贡献读取机制接入。

### 第二批：会话数据与功能视图

接入会话摘要、消息分页、工具详情与更新通知，开放会话标签、工具面板、对应按钮和扩展设置。使用一个只读记录列表验证数据、导航和会话切换，不实现完整轨迹产品。

需要业务工具的现有 Apps 保持可用。客户端扩展 SDK 不增加直接工具执行旁路。

### 第三批交付的侧栏工作台

开放 `main.page` 和侧栏入口。先用一个带内部标签的本地 HTML 验证安装后发现入口、主区域打开、切换内部标签和停用清理。工作区数据和 Agent 任务用各自获准的后台能力处理。

## 15. 验收与失败处理

| 范围 | 必须证明的行为 |
| --- | --- |
| 清单和资源 | 有效资源可读；重复 ID、未知位置、越界路径、错摘要和不支持版本明确失败 |
| 安装权限 | 预览显示真实读取范围；未批准正文权限不能读取消息或工具正文 |
| 页面隔离 | 无 Node、无任意 IPC、无宿主 DOM；伪造插件、窗口、会话或旧绑定不能扩大能力 |
| 生命周期 | 切路由不重建浮窗；收起停止数据订阅；关闭释放 frame、通道和订阅 |
| 会话切换 | 旧响应不进入新会话，分页与游标不串线，无活动会话时返回空上下文 |
| 数据体量 | 长会话按页读取，多个扩展复用上游订阅，不重复拷贝全部历史 |
| 断线和连接切换 | 保留草稿，停止旧连接访问，不把同名插件或会话当作同一身份 |
| 起始页资源型视觉 | 图片和动画真实可读，静态封面可用，选择跨重启保留，移动源文件后正常显示 |
| 起始页代码型视觉 | 非 Aora 实现可运行；尺寸、主题与减少动态效果输入正确；替换和离开后释放图形资源 |
| 功能独立 | 修改起始页选择和配置，不改变独立宠物窗口、偏好、交互或实例 |
| 浮窗交互 | 各主页面常驻，位置可恢复，窗口缩小时可找回，不挡宿主确认框 |
| 侧栏工作台 | 侧栏入口打开所声明的主区域页面，内部标签可切换，停用后移除入口和页面 |
| 更新和停用 | 更新不暗换活动代码；停用立即撤入口和能力；其他插件不受影响 |
| 原 Apps 回归 | 官方 AppBridge、现有工具权限、iframe 来源及草稿关闭规则保持正确 |

实现时运行受影响包类型检查、对应单元测试与真实 Electron 行为测试，覆盖生产 Main、preload、隔离 iframe 和客户端 SDK。无需截图或模型 API 调用。

文档与目录变化运行 `pnpm check-docs` 和 `pnpm check:retired-ui`；基础代码变更按范围运行 `pnpm check:architecture`。不把一次全量测试作为每个小步骤的固定前置。

错误只重试无副作用的读取；关闭与写配置失败要保留原视图或原选择，并显示真实结果。页面异常允许用户关闭或重开，不无限自动重启。

退出本方案可停用全部客户端贡献，保留现有对话与 Apps。资源和客户端偏好独立于会话数据库，无需修改或回滚会话数据。

## 16. 风险、前提与调研范围

最关键的前提是：有限的读取与界面动作足以覆盖主要客户端定制。如果具体扩展必须执行本机任务，应接入原有 Tool 或 Apps 能力；不在 SDK 中补一个任意执行入口。

主要成本是可维护的公开接口，而不是拖动浮窗。需要给每个位置和方法维护参数、数据范围、失败行为及版本说明，并提供可查询的目录。

基础机制、资源导入和独立小组件不要求新账号、API Key、外部服务或额外的宿主依赖。代码型起始页扩展可携带自己选取的浏览器库。sharp 只处理图片和动画的封面；资源协议与隔离能力来自现有 Electron 实现。

现有说明把旧 Native UI 退役。本提案不复用其字段和历史记录；新增客户端贡献需要清楚标注与 MCP Apps 的分工，并持续通过退役检查。

2026-11-30 的参考项目对照依据为两边的本地源码和 Git 历史。OpenHarness 第一批随后在 Windows 桌面验证了从安装插件到跨页面使用、重启恢复的流程，见[第一批验收记录](../plans/2026-11-30-desktop-ui-extensions-batch-1.md#实施与验收记录)。

## 17. 参考与当前实现依据

- [DeepSeek Slots 中文说明](https://github.com/deepseek-ai/deepseek-harness/blob/ddefc45fbc/docs/subsystems/slots.zh.md)：位置树、输入数据与清理归属。
- [DeepSeek 轨迹注册实例](https://github.com/deepseek-ai/deepseek-harness/blob/ddefc45fbc/packages/client/ui-trajectory/src/client/index.ts)：具名会话视图的实际注册。
- [VS Code Contribution Points](https://raw.githubusercontent.com/microsoft/vscode-docs/main/api/references/contribution-points.md)：清单中的视图和菜单入口。
- [VS Code Webview](https://code.visualstudio.com/api/extension-guides/webview)：隔离内容、消息通信与视图状态。
- [VS Code 官方视图样例](https://github.com/microsoft/vscode-extension-samples/blob/main/webview-view-sample/src/extension.ts)：视图创建、消息接收和资源限制。
- [MCP Apps 官方说明](https://modelcontextprotocol.io/extensions/apps/overview)：工具、页面和宿主之间的交互模型。
- [ext-apps 1.1.2 AppBridge](https://github.com/modelcontextprotocol/ext-apps/blob/v1.1.2/src/app-bridge.ts)：本次核对版本的公开桥接能力。
- [Electron 安全说明](https://www.electronjs.org/docs/latest/tutorial/security)：隔离、IPC 来源与资源协议要求。
- 项目当前说明：[插件体系](../../plugin-system.md)、[MCP Apps](../../mcp-apps.md)、[客户端同步](../../client-sync-flow.md)、[产品接入边界](../../product-surface-integration.md)。
