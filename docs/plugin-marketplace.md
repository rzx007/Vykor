# 插件市场

> 状态：当前实现与使用说明。

插件页的“浏览市场”从登记的 HTTPS 来源读取目录，用户选择插件后，宿主下载固定版本的 ZIP、校验内容，再进入现有 Native Plugin 安装流程。

## 官方来源

- [源码与发布规则](https://github.com/rzx007/vykor-plugins)。
- [市场目录](https://rzx007.github.io/vykor-plugins/marketplace.json)。
- [版本安装包](https://github.com/rzx007/vykor-plugins/releases)。

首批插件为 Excalidraw 1.0.0、Text Inspector 1.2.2、Notes 1.0.2。普通用户不需要 GitHub 登录、Git 或 npm；Excalidraw 运行服务需要 Node.js 24 或更新版本。

在插件页搜索、查看详情后点击安装。已有本地或其他来源的同 ID 插件会显示关联或更换来源入口，并明确确认替换。新增插件在下次读取应用目录或准备新消息时加入原会话宿主。正在准备或执行的任务继续使用开始时的插件范围，后台工作流继续执行。查询或重放原安装回执不会触发刷新。市场示例消息由用户主动发送。

市场和已安装列表共用现有的图标、列表行与间距，描述只显示一行，超出部分省略，鼠标悬停可查看完整描述；宽窗口双列、窄窗口单列。点击名称进入共用的插件详情页，返回保留搜索；版本、来源、兼容要求与许可证放在详情中。没有详细介绍时不重复简介，也不显示占位内容。安装成功使用轻量提示，原安装回执仍可在对应插件详情中查看，不把其他来源同 ID 插件的回执混在一起。

插件作者可在 `.vykor-plugin/plugin.json` 声明 `icon`、`displayName`、`introduction`、`prompts` 和 `homepage`。图标使用图片 base64 data URI 或 HTTPS 地址；包内图片由作者在构建时转成 data URI，不使用相对路径。发布工具把这些展示信息加入目录；HTTPS 图标沿用宿主已有加载机制，缺失或加载失败使用默认图标。市场与已安装详情共用作者介绍和使用示例展示；市场示例在收到对应来源的安装成功回执、取得真实安装状态并确认权限齐全后才能使用，必须手动点击。旧目录没有这些可选字段时仍可浏览和安装。展示信息不授予权限，权限仍从实际安装包读取。

## 自定义来源

通过插件页“添加 → 添加插件源”输入 HTTPS 目录地址，也可在市场的“插件源”中管理已有来源。来源停用或移除会撤销待确认安装，但保留已安装插件及其数据。内置来源可以停用，不能移除。

自定义源的 ZIP 必须与目录同源，不能重定向到陌生域名。目录格式来自 [市场契约源码](../packages/plugin-contracts/src/marketplace/marketplace.ts)：插件 ID、名称、版本必须与实际包一致；安装包需要明确的 SHA-256、大小及宿主最低版本，Node 和平台要求按需声明。官方源的 GitHub Release 跳转只允许固定仓库与正常资源域名。

使用槽位内 `mcpApp` 声明的包要求 Vykor 1.2.35 或更新版本。发布迁移包时沿用原插件 ID 并提高插件版本，安装器会继续使用该 ID 对应的数据目录。

来源身份绑定规范化目录地址，不相信远端清单自称官方，也不因市场名称相同而合并。目录缓存 15 分钟，手动刷新跳过缓存；离线展示缓存和更新时间，不能用过期的不可用来源开始新安装。

## 安装和更新

1. 服务端读取目录，从来源、插件 ID 和版本选择条目，流式下载并核对大小、摘要和归档安全。
2. 从实际清单读取权限，固定候选包与内容摘要。Main 保管权限、操作 ID 和窗口/工作区关联，页面只得到短期确认凭据。
3. 新权限或换源需要明确确认。同源更新可复用仍有效的原授权，在安装锁内再次检查是否已撤销。
4. 原 Installer 创建不可变代码快照。提交前再次检查来源、取消和过期状态。同 ID 更新需要取得后台维护窗口，撤销对应应用凭证并确认旧插件后端已经停止。安装记录和成功回执随后一起原子写入 `installed.json`。
5. 安装失败保留原安装。旧后端未确认退出时，宿主继续持有原实例，重试时先确认退出。旧后端已退出而写盘失败时，原页面下次刷新可以按原安装记录恢复。连接中断后查询原 `operationId`，未知结果可刷新安装列表核对。

安装回执保留 7 天、最多 1000 条。未知或过期回执不能作为重复执行的依据。市场没有自动安装更新、自动依赖安装或代码热替换。

## 权限、应用和草稿

市场的分类、展示信息和能力标记不授予权限。`pluginData:write` 继续只授权已声明的应用专用工具保存自身数据，模型调用不能借用这份授权；工作区导出、覆盖文件仍按原流程确认。工具执行的原操作回执不改变。

安装其他插件时，已打开的应用继续使用原来的后端连接，等待确认的操作沿用原凭证。同一会话里的模型工具和应用页面共用该插件的后端。

同 ID 更新遇到活跃任务时会提示稍后重试，已安装版本和应用凭证仍有效。进入替换后，宿主先撤销对应凭证并确认旧后端停止，再发布新版。会话、页面和插件数据继续保留，旧页面上的代码快照和内存草稿随页面关闭而结束。要使用新版，先处理草稿，再从菜单打开新页面。无关页面在全局维护期间提交操作会收到明确的忙碌回执，可以在窗口释放后再试。

普通 ZIP、Git 和本地安装也识别已绑定的来源，不能绕过换源确认。受管理插件不能被市场替换。SHA-256 用于确认下载内容与目录相同，不是独立的作者签名。

网络下载保持 HTTPS 证书和主机名验证，拒绝回环、内网及不安全重定向。内置固定来源允许本机 TUN 代理将域名映射到 `198.18/15`，此例外不允许回环或 RFC 1918 地址，也不扩展自定义源的访问范围。

## 代码职责

- [目录格式与数据类型](../packages/plugin-contracts/src/marketplace/marketplace.ts)：校验分发数据。
- [来源读取和下载](../packages/plugin-sources/src/marketplace/marketplace.ts)：来源配置、缓存、网络边界及下载校验。
- [安装协调](../packages/server/src/application/default-services/extensions/marketplace-service.ts)：候选包、兼容要求、权限、来源和安装回执。
- [原 Installer](../packages/plugins/src/installation/installer.ts)：代码快照与安装记录提交。
- daemon 提供市场 HTTP 请求与响应，Desktop 主进程通过 SDK 调用。 [HTTP 入口](../packages/server/src/http/routes/marketplace.ts) · [SDK 市场接口](../packages/client/src/resources/plugins/plugin-resource.ts)
- Protocol 提供市场通信类型，Desktop 适配器通过公开 SDK 的 HTTP 传输发送请求。来源包复用插件契约的分发格式校验。 [Protocol](../packages/protocol/src/index.ts)
- [桌面市场](../apps/desktop/src/renderer/src/components/desktop/plugin-page/plugins/marketplace.tsx)：可信窗口经 SDK 取得候选、提交用户确认并查询原安装回执。

## 源码、贡献与发布

[官方插件源码](https://github.com/rzx007/vykor-plugins/tree/main/plugins)、测试、打包和发布统一由市场仓库维护：Excalidraw 位于 `plugins/excalidraw`，研究与写作位于 `plugins/knowledge-work`，办公文档位于 `plugins/office-work`。宿主保留协议、SDK、create-plugin Skill、天气模板及 `examples/plugins/`，桌面不附带正式插件归档。已有安装和应用草稿不受影响；原本地安装需明确关联市场来源后才能从该来源更新。

市场仓库的 `marketplace.json` 是构建输入，不是公开索引。官方条目使用 `localPath` 指向市场仓库内的插件；代码、测试和版本修改通过该仓库的 PR 一起审查。第三方插件保留独立仓库；收录或升级 PR 固定 `source.repository`、完整 40 位 `source.commit` 与 `source.path`，构建时干净检出该提交。`source.path` 必须是该提交内真实子目录（如 `plugins/my-plugin`），不能使用仓库根 `.`、空段、`.`/`..` 段、冒号或反斜杠。贡献步骤见[市场贡献说明](https://github.com/rzx007/vykor-plugins/blob/main/CONTRIBUTING.md)。

[GitHub 插件](https://github.com/rzx007/vykor-plugin-github/tree/main/plugins/github)保持独立仓库，通过真实子目录 `plugins/github` 和固定源码提交收录，插件 ID 保持 `dev.vykor.github`。已发布宿主在检查 `requires.host` 前解析来源路径，不能用最低版本要求跳过不兼容路径，否则整个市场目录都会被拒绝；不把源码复制到市场来绕过目录要求。

官方产物记录市场 CI 实际 checkout 的提交，不能拿旧提交冒充未提交源码。本地带未提交改动的构建仅作预览，不能发布；正式构建检查、来源记录和预览发布阻断均由市场仓库负责。生成确定性 ZIP 后，先发布不可变 Release，后更新 Pages 目录；同版本摘要变化会拒绝发布，旧版本保留。宿主和插件分别发版，见[官方插件独立发布](./release-process.md#官方插件独立发布)。
