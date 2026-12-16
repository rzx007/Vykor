# 插件应用（MCP Apps）

MCP Apps 是页面与宿主之间的标准交互协议。页面使用官方 App SDK 请求工具、接收结果和引用选区，宿主按插槽展示页面、核对授权并转交请求。

根清单保持 `schemaVersion: 1`，通过 `components.desktop: "./ui/desktop.json"` 指向桌面声明。桌面声明也用版本 1。把页面放在 `slots["conversation.view"]` 或 `slots["tools.panel"]`，并在需要调用工具或接收结果的条目中添加 `mcpApp`。默认工程通过 `scripts/create-plugin.mjs --backend native|mcp` 选择后台，两版共用业务代码与页面。

## 两种后台的制作与运行流程

| 项目 | Native Tool＋MCP Apps | MCP 服务＋MCP Apps |
| --- | --- | --- |
| 后台接口 | Vykor 的 registerTools / invoke | 标准 MCP 的工具和资源接口 |
| 根清单组件 | components.tools 和 components.desktop | components.mcpServers 和 components.desktop |
| 页面来源 | 页面条目的 html 指向包内离线 HTML | mcpApp.server 的 resources/read 返回 HTML |
| 工具关联 | mcpApp.tools 中的 tool、visibility 和 showResult | MCP 工具的 _meta.ui.resourceUri 与页面声明匹配 |
| 页面数据 | metadata.appData，由宿主转换 | MCP 结果 structuredContent |
| 执行进程 | 原 Tool Host 子进程 | MCP 服务进程；模板通过 stdio 启动 |

### Native Tool＋MCP Apps

1. 实现 `registerTools`，返回真实工具名、inputSchema 和 invoke。根清单声明工具入口。
2. 在插槽条目中声明 `id`、`title`、包内 `html` 和 `mcpApp.tools`。工具项用注册名 `tool` 和来源 `visibility`。给模型可见工具添加 `showResult: true`，让页面收到 Agent 的成功结果。参数来自真实注册。
3. 构建离线页面和 Native 工具，安装时批准页面及实际工具所需权限。
4. 宿主读取包内 HTML，在右侧沙箱运行；页面使用官方 App SDK。
5. 页面调用路径为页面 → 宿主校验 → Native 适配 → Tool Host／Guard → invoke → 业务代码。
6. 文字放 `content`，页面数据放 `metadata.appData`；宿主转为 `structuredContent` 后返回。

Native 的适配只发生在宿主内部，页面协议仍是标准 MCP Apps，无需额外 MCP 服务。Native Tool 指工具接口，不指操作系统原生界面。

### MCP 服务＋MCP Apps

1. 实现标准 MCP 工具、资源列表与读取接口；根清单指向 MCP 服务配置。
2. 工具通过 `_meta.ui.resourceUri` 关联页面，并声明 `visibility`。页面资源类型为 `text/html;profile=mcp-app`。
3. 在同一页面条目写 `"mcpApp": { "server": "notes", "resourceUri": "ui://notes/editor" }`，其中 `server` 引用本插件已声明的 MCP 服务。页面 URI 必须与工具的 `_meta.ui.resourceUri` 一致。
4. 构建服务入口和离线页面，安装批准后由宿主启动服务。天气模板使用 stdio，即进程标准输入输出。
5. 宿主用 `resources/read` 取得 HTML，在宿主沙箱运行；HTML 不在服务进程内运行。
6. 页面调用路径为页面 → 宿主校验 → MCP Client → `tools/call` → 服务业务代码，结果直接带 `structuredContent`。

页面与宿主通过 postMessage 上的 JSON-RPC 通信；宿主与 MCP 服务通过另一段 MCP 连接通信。页面不直接连 stdio，也不直接请求天气网站。MCP 后台接口可由其他兼容客户端使用；展示页面还需要目标宿主支持 MCP Apps，安装与授权仍按目标宿主规则。

两版天气工程都从 `plugin.config.json` 生成工具名。MCP 版以 `ui://<name>/panel` 提供页面，Native 版使用条目中的离线 HTML。Native 通过宿主 context 取得数据目录、会话和工作区，MCP 通过宿主注入的环境绑定取得对应值。模板页面使用 `tools.panel`，可在右侧面板打开。`assets/text-inspector/` 是更小的 Native 接线参考。

Native 工具保留普通 `content` 文字，页面数据写入 `metadata.appData`，宿主将它转成 MCP `structuredContent`。普通业务工具不生成可信 appId、requestId、控制版本或宿主执行状态。业务文档 revision 与 operationId 可以由业务维护，不能冒充宿主回执。app-only 可见性只限制调用入口，不能单独授予执行权限。

## 页面入口与结果

工具声明页面关联后，宿主才知道应把结果送到哪里。单纯返回 JSON、HTML 或文字，不等于注册了页面。

| 谁发起 | 页面要写的逻辑 | 宿主怎样反馈 |
| --- | --- | --- |
| Agent 调用工具 | connect 前注册 app.ontoolresult，校验并渲染数据 | 原结果返回 Agent；可信成功结果按原会话、插件、后台关联推给页面 |
| 用户点击按钮 | 绑定事件，await app.callServerTool，处理返回值和错误 | 结算原 Promise；不重复触发 ontoolresult |
| 用户直接打开页面 | 优先使用已有结果或读取已授权的只读资源 | 初始化工具调用仍需等待会话接单 |

菜单与历史工具结果都打开同一声明的页面。同一会话中的同一插件页面共用应用 ID 和挂载，切到另一个会话使用该会话自己的状态。已打开页面保留当前内容和草稿。历史结果读取失败时仍可使用当前页面。查看历史结果不会重新执行工具。

Agent 使用原会话工具调用链，不先向页面发请求。页面操作则由宿主创建工具 Run（一次执行记录）；两条路径复用实际工具，继续接受各自的权限与来源检查。

下面是按钮接线示意，省略渲染和错误界面；`names` 使用生成工程的真实工具名，不能硬编码另一插件的工具名称。

```js
import { App, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { names } from "../src/identity.mjs";
const app = new App({ name: "My Weather", version: "1.0.0" }, { availableDisplayModes: ["fullscreen"] });
function show(result) {
  if (result.isError) throw new Error("工具失败，请查看回执");
  // 校验 structuredContent 后显示；这里不能再次调用工具或保存。
}
app.ontoolresult = show; // Agent 结果；必须在 connect 前注册。
app.onhostcontextchanged = context => {
  if (context.styles?.variables) applyHostStyleVariables(context.styles.variables);
};
await app.connect();
document.querySelector("#read-plan").addEventListener("click", async () => {
  try {
    const result = await app.callServerTool({ name: names.ReadPlan, arguments: {} });
    show(result); // 主动返回值不会自动触发 ontoolresult。
  } catch (error) {
    // 显示失败或待核实状态，保留输入；不直接重放写入。
  }
});
```

先登记 `ontoolresult` 再 `connect()`。连接成功后，Agent 仍可能占用同一会话，连只读 `callServerTool()` 也可能暂时不接单。初始化优先展示已有结果。天气模板的 MCP 版通过 `resources/read` 补齐备忘和收藏，Native 版必须调用工具读取时，只有 `error.data.code === "plugin_app_busy"` 和 `error.data.notAccepted === true` 同时成立才短暂限次重试。页面隐藏或关闭时停止，耗尽后保留「读取新版」按钮。原始 `-32600` 保留用于诊断。

天气 MCP 服务还可订阅备忘与收藏资源。资源变更通知只说明数据已变化，页面仍要读取最新资源、检查版本并保留本地草稿。MCP Apps 不会自动实现保存、冲突合并或表单持久化，这些由插件业务负责。

## 插件数据的有限自动保存

根清单声明 `permissions.pluginData: ["write"]`，安装时批准 `pluginData:write`。Native 在 `mcpApp.tools` 的对应工具项添加授权，MCP 在 `mcpApp.toolPolicies` 添加授权。Native 页面内的示例工具项如下：

```json
{
  "tool": "MyWeatherSavePlanDraft",
  "visibility": ["app"],
  "authorization": "plugin-data-write",
  "maxArgumentsBytes": 65536
}
```

这只允许页面把已编辑的备忘、收藏保存到当前插件数据目录。保存工具不接收 URL、后台地址、数据目录、会话或文件路径，不读取网络，不导出工作区文件。模型工具 `ApplyPlanOperations` 和导出工具 `ExportPlan` 不加这项策略，继续使用普通确认。不能给模型可见工具或任意网络/文件操作套上自动保存权限。

页面同一时刻只发送一次保存，收到 `saved: true` 且 operationId、文档和 revision 匹配的业务回执后才标成已保存。在途请求之后的新输入继续留在本地，不能被旧结果覆盖。后台将新版本和操作回执原子写入 SQLite：同 operationId 同参数返回原结果，异参数拒绝。

冲突时显示最新文档并保留收到的草稿；迟到回复不降低已知版本，读到相同版本不取消自动保存。用户明确采用新版时，通过同一有限保存工具确认清除后台冲突草稿，收到回执后再显示成功。错误或 unknown 时保留当前输入，不自动重试写入。恢复时只查询原 operationId 的 `GetOperation`，不能换 ID 重放；没有回执也不能推断失败。导出文件已发布但后续回执提交失败时，`operation_outcome_unknown` 同样进入待核实状态。如果宿主仍阻止调用，就显示待确认状态并继续保留草稿。收藏持久化并按插件共享，天气缓存只保留在后台实例内存；出行文档、回执和冲突草稿按会话隔离。只有后台收到并保存的数据可承诺恢复，尚未送达后台的最后输入不能保证跨关闭或重启恢复。

## 可见上下文与普通消息

`app.updateModelContext({ content: [{type:"text",text}], structuredContent: selection })` 把明确选中的内容加入原会话可见条目；不覆盖输入框，也不自动发送。普通发送时仍重新检查来源、授权和版本。用户可移除条目。

天气模板的出行选区包含 documentId、revision 和条目 ID；文档版本变化后旧选区不能直接作为写入依据，模型先读取最新文档。天气选区保留地点、日期、来源和时区，不能把引用操作当成修改或导出授权。

`app.sendMessage({ role:"user", content:[{type:"text",text}] })` 经宿主确认后发送普通用户消息，成功保持应用打开。只支持文本角色 user，不发送主输入框已有草稿。先检查 `app.getHostCapabilities()` 的 message/updateModelContext 能力。消息总共最多 4096 个 Unicode 字符；上下文结构化 JSON 最多 32 KiB。只携带必要选区，超限提示用户减少选择，不静默裁剪。

工具参数默认最多 64 KiB。Native 的工具项或 MCP 的工具策略可用 `maxArgumentsBytes` 为对应工具设置上限。Native appData 最多 256 KiB、MCP 结果最多 1 MiB、HTML 最多 16 MiB、资源解码总量最多 8 MiB。Text Inspector 在原文 JSON UTF-8 超过 48,000 字节时仍返回文字检查结果，省略交互数据。

## 构建、安装和更新

作者生成独立工程后使用 Node.js 24 执行 `npm ci` 和 `npm run build`。package.json/package-lock.json 锁定官方 `@modelcontextprotocol/ext-apps` 1.1.2，以 esbuild 打包页面；MCP 另将官方 SDK 1.29.0 打包进服务入口。依赖准备需要 npm 或本地缓存，默认工程最终安装的 `dist/ui/panel.html` 是单文件，后台入口也已构建，安装时不构建、不下载依赖。不得分发 node_modules、使用 CDN、外部脚本/字体或私有页面 SDK。完整检查和打包见 [验证与交付](verification.md)。

保留原插件 ID，重建 HTML、提高版本并重新导入。插件数据随原 ID 保留。旧声明移入页面条目后，移除独立的 `apps.json` 与后台映射。市场包的最低宿主版本为 Vykor 1.2.35。安装需要 ui:render/ui:invoke-own-tools，调用继续检查实际工具权限和会话限制。

## 常驻页面边界

切换面板或会话仅隐藏同一 iframe，保留输入和光标。隐藏脚本不能发起新工具、消息或上下文请求；已发送工作继续结算。取消、丢响应和 unknown 不自动重放。unknown 持久阻止后续工具和消息，重开不能解除。

官方 1.1.2 的实验能力 schema 会剥离自定义 namespace，当前不装配 widgetState。窗口关闭或重启不保证表单恢复；跨重启业务数据由插件自行使用原 dataDir 保存。页面没有 Node、preload、父 DOM、文件、网络、子 frame、任意 IPC 或剪贴板权限。不要手写通信协议或用 innerHTML 渲染用户数据。

页面通过官方 `App` 的 `availableDisplayModes` 声明显示模式。宿主按页面槽位决定位置，并按握手结果选择显示模式。页签隐藏时，Vykor 通过 `hostContext.containerDimensions` 的零宽高通知页面。同步大小或切换可见性保留当前 iframe 和草稿。
