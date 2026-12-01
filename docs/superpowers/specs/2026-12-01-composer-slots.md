# 会话输入框的三个插件位置

2026-12-01。桌面按位置读取插件清单，在真实会话中渲染视图入口或 React 控件。

## 用户在哪里看到插件

```text
[输入框上方的扩展]
┌────────────────────────────────────────────────────────┐
│ 输入消息                                               │
│ ＋  权限  …  [左侧扩展]      [右侧扩展]  模型  ◌  发送 │
└────────────────────────────────────────────────────────┘
```

| 公开位置 | 「已安装」详情中的名称 | 桌面布局 |
| --- | --- | --- |
| `composer.above` | 输入框上方 | 在卡片外紧邻输入框，内容可以使用输入框宽度 |
| `composer.toolbar.left` | 输入框工具栏左侧 | 跟在左侧内置控件之后 |
| `composer.toolbar.right` | 输入框工具栏右侧 | 在模型选择器之前，发送或停止始终位于末端 |

三个位置共用一套声明。把同一条声明从左侧移到上方，只改变它出现的位置。每个位置可有多个条目，没有条目时不占位。「已安装」详情直接读取静态声明，在现有位置示意图上分别标亮这三个区域；查看详情时无需执行插件。

## 一份完整的声明示例

以下是 `ui/desktop.json` 的声明示例。文件路径以插件包根目录为基准。三个位置都支持用 `targetId` 打开已有视图，或用 `component` 渲染插件自己的交互。

```json
{
  "schemaVersion": 1,
  "slots": {
    "tools.panel": [
      { "id": "records", "title": "会话记录", "html": "./ui/records.html" }
    ],
    "composer.above": [
      { "id": "open-records", "title": "打开记录面板", "icon": "panel-right", "targetId": "records" }
    ],
    "composer.toolbar.left": [
      { "id": "templates", "title": "选择模板", "component": "./dist/templates.js" }
    ],
    "composer.toolbar.right": [
      { "id": "focus-timer", "title": "专注计时", "component": "./dist/timer.js" }
    ]
  }
}
```

| 条目写法 | 桌面行为 |
| --- | --- |
| `icon` + `targetId` | 桌面绘制按钮。点击后在当前会话打开同一插件声明的 `tools.panel` 或 `conversation.view`，沿用现有目标校验。 |
| `component` | 桌面就地渲染插件提供的 React 组件。模板组件绘制入口并在点击时展开选项，计时器组件直接显示「◷ 24:36 ⏸」。 |

每个条目都有插件内唯一的 `id` 和面向用户的 `title`，两种写法互斥。原生组件在包清单的 `permissions.desktop` 声明 `render` 和 `nativeComponent`。模板组件再声明 `composer.insert`。选中模板后，`await insertDraft(text)` 请求在当前草稿末尾追加文字。用户确认后，桌面核对会话和权限并将焦点交还输入框。返回值表示是否实际完成追加。

## 原生组件如何挂载

DSH 的插件在客户端入口调用 `slots.register(..., Component)`，输入框在布局中调用 `renderSlot`。这里借用它直接渲染 React 组件的做法，由 Vykor 的静态清单指定组件和位置。[DSH 工具栏](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c5/packages/client/ui-conversation/src/client/skeleton/InputBar.tsx#L534-L550) · [DSH 模型选择器注册](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c5/packages/client/ui-model-selection/src/client/index.ts#L170-L200)

1. 插件打包一个 JS 模块（ESM），默认导出 React 组件。首版产物为单个 JS 文件，第三方依赖由作者打包；React 与 JSX 运行时引用由桌面解析到宿主使用的同一份 React，以便组件正常使用 hooks。
2. 安装校验器将声明的 JS 纳入现有插件资源快照，记录类型和内容摘要。桌面主进程按当前来源、启用状态、安装版本及摘要提供可加载的模块地址。开发版和打包版都需在桌面内容安全策略允许的受控地址下加载。
3. 当前会话的输入框出现后，桌面按需加载模块，将默认导出当作 React 组件渲染，传入当前 `sessionId` 和 `placement`。同一版本可复用模块代码，每个条目单独挂载。加载失败或组件渲染报错时，只在该条目显示失败提示，输入框可以继续发送。
4. 离开会话、停用插件或替换版本时，桌面卸载对应组件并使其会话回调失效。组件展开的浮层随组件卸载，插件负责清理自己启动的订阅和定时器。需要跨会话切换保留的业务状态由插件按会话保存，例如计时器存截止时间、暂停时存剩余时长。

**原生组件的信任范围。** `component` 与桌面运行在同一个渲染页面，可接触宿主 DOM 和页面上可用的接口。安装或更新确认会列出「在桌面界面中运行插件代码，可访问当前页面和桌面接口」权限。首次新增原生组件的版本需要获得这项授权。市场和本地导入使用相同的权限说明。卸载组件会结束正常的 React 生命周期，已执行的代码可能产生持久影响。

## 工具栏交互

- **空间充足时**，按稳定顺序展示条目；同一插件按声明顺序排列，跨插件按插件 ID 排列。宿主按钮显示图标，悬停或键盘聚焦时能看到名称。原生组件可以用紧凑的图标、文字或状态，沿用桌面主题。
- **空间不足时**，两侧分别把放不下的条目收进该侧的「更多」。列表显示条目名称和插件来源。按钮仍可直接操作；原生控件在展开区域仍可使用，同一条目只保留一个活动实例，收起、展开和窗口缩放都不能重置计时。
- **选择模板时**，组件处理点击外部和 Esc 关闭，取消后焦点回到触发入口。切换会话时收起旧会话的模板列表，已发起的插入不能落到新会话。工具栏按钮和插件控件的普通点击都不能意外提交表单。

## 交付与验收

1. **位置和视图入口。** 更新合同、清单校验、桌面布局、会话目标核验及「已安装」位置示意图。删除公开名 `composer.actions`，示例插件、作者技能和市场示例直接使用 `composer.above`。从实际会话的输入框上方打开记录面板。
2. **原生组件。** 接通 JS 资源读取、共享 React、安装提示、会话回调和挂载生命周期。从工具栏展开模板列表、选择模板并核对草稿和焦点，再覆盖拒绝插入权限及操作中途切换会话。用真实计时器走通「开始 → 缩窄 → 在更多里暂停 → 拉宽 → 切换会话再返回」。覆盖加载失败、停用、升级以及同一声明换到三个位置的情况，核对发送或停止按钮仍可使用。

桌面接入点可从[已有会话按钮](../../../apps/desktop/src/renderer/src/components/desktop/shell/desktop-extensions/session-entries.tsx)、[输入框工具栏](../../../apps/desktop/src/renderer/src/components/desktop/conversation-page/composer/composer.tsx)、[桌面资源合同](../../../packages/plugin-contracts/src/manifest/desktop.ts)和[现有插件示例](../../../examples/plugins/session-records/ui/desktop.json)进入。
