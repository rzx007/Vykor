# 会话输入框的三个插件位置

2026-12-01。桌面按位置读取插件清单，在真实会话中渲染打开隔离视图的入口。本轮保留 React 组件声明、代码和插槽，停用同页面组件执行；后续隔离方案另行确认。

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

以下是 `ui/desktop.json` 的声明示例。文件路径以插件包根目录为基准。三个位置都支持用 `targetId` 打开已有隔离视图；示例中的 `component` 仅展示保留的声明格式，当前不会执行。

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
| `component` | 保留声明和资源，不挂载到可信主页面；安装批准和读取模块字节均不会开启同页面执行。 |

每个条目都有插件内唯一的 `id` 和面向用户的 `title`，两种写法互斥。组件资源沿用包清单中的 `render` 和 `nativeComponent` 声明及安装校验。已有隔离视图可从 `@rzx/plugin-view` 连接窗口并声明 `composer.insert`，用 `await host.composer.insert({ text })` 请求向当前草稿末尾追加文字。用户确认后，桌面核对会话和权限并将焦点交还输入框。追加完成时调用正常返回，未完成时抛出错误。

## 组件执行边界

远程方案曾直接加载插件 JS 模块，与可信主页面共用 React 并访问页面接口。这会使插件继承主页面权限，用户已确认本轮停用。宿主拒绝同页面组件挂载，也不向插件提供同页面模块执行地址。

组件声明、包内 JS、资源快照与摘要校验继续保留，目录和资源通过阶段 4B 的普通限权 SDK 读取。读到模块字节只证明资源身份和读取授权，不允许执行它。三个输入框位置仍可由 `targetId` 打开同一插件的隔离 iframe 视图，通过有限 SDK 访问宿主。

后续隔离执行方案须另行确认。本文件只保留交互目标，不规定新运行框架。插件不能取得主页面凭据、任意 IPC 或宿主 DOM；需要原生能力时，仍由 daemon 定义接口、核对授权并派发，具体宿主实现。[统一权限边界](./2026-11-30-desktop-daemon-direct-connection.md#有限-ui-扩展与原生能力)

## 工具栏交互

- **空间充足时**，按稳定顺序展示条目；同一插件按声明顺序排列，跨插件按插件 ID 排列。宿主按钮显示图标，悬停或键盘聚焦时能看到名称。
- **空间不足时**，两侧分别把放不下的条目收进该侧的「更多」。列表显示条目名称和插件来源，按钮仍可直接操作。普通点击不能意外提交表单。
- **后续组件交互目标**包括紧凑状态展示、模板浮层的 Esc 与焦点处理，以及溢出区域与原位置切换时不重置计时。切换会话时关闭旧会话浮层，已发起的插入不能落到新会话。这些目标须在隔离实现确定后验收。

## 交付与验收

1. **位置和视图入口。** 更新合同、清单校验、桌面布局、会话目标核验及「已安装」位置示意图。删除公开名 `composer.actions`，示例插件、作者技能和市场示例直接使用 `composer.above`。从实际会话的输入框上方打开记录面板。
2. **本轮组件边界。** 有效组件声明和模块资源仍能通过校验与限权读取，但已批准 `nativeComponent` 的插件也不能在可信主页面执行。拒绝挂载不影响三个位置的 `targetId` 按钮、现有隔离视图及输入框发送。
3. **后续隔离实现的验收目标。** 确认方案后，再验证模板插入、拒绝权限、切换会话、停用与升级，并用计时器覆盖「开始 → 缩窄 → 在更多里暂停 → 拉宽 → 切换会话再返回」。这些组件交互不计入本轮已交付能力。

桌面接入点可从[已有会话按钮](../../../apps/desktop/src/renderer/src/components/desktop/shell/desktop-extensions/session-entries.tsx)、[输入框工具栏](../../../apps/desktop/src/renderer/src/components/desktop/conversation-page/composer/composer.tsx)、[桌面资源合同](../../../packages/plugin-contracts/src/manifest/desktop.ts)和[现有插件示例](../../../examples/plugins/session-records/.vykor-plugin/plugin.json)进入。
