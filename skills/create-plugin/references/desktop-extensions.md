# 桌面扩展

桌面侧栏工作台、会话标签、输入框按钮和全局外观使用 `components.desktop`。会话标签或右侧面板要接收工具结果或调用工具时，在对应页面条目添加 `mcpApp`。[MCP Apps 接入](plugin-apps.md)

以下 SDK 和源码示例以 Vykor `1.2.35` 主线为基准。[市场目录](https://rzx007.github.io/vykor-plugins/marketplace.json)中的狐狸桌面、会话记录和侧栏工作台均声明宿主最低版本为 `1.2.35`。

## 声明一个侧栏工作台

在插件根目录保存 `.vykor-plugin/plugin.json`：

```json
{
  "schemaVersion": 1,
  "id": "example.my-workbench",
  "name": "my-workbench",
  "version": "1.0.0",
  "components": { "desktop": "./ui/desktop.json" }
}
```

在同一插件内保存 `ui/desktop.json`。其中的 HTML 路径相对于插件根目录。

```json
{
  "schemaVersion": 1,
  "slots": {
    "main.page": [
      {
        "id": "workbench",
        "title": "我的工作台",
        "html": "./ui/workbench.html",
        "navigation": { "position": "sidebar", "icon": "layout-dashboard" }
      }
    ]
  }
}
```

宿主根据 `components.desktop` 在安装时请求 `desktop:render`。批准后，用户从桌面侧栏打开隔离页面。这个例子只读窗口信息，页面的交互和布局由插件管理。

## 获取 SDK 并构建离线页面

`@rzx/plugin-view` 是 Vykor 工作区包。独立插件可以从同一个固定提交取浏览器入口，它没有运行时依赖。在插件根目录下载源码。Windows PowerShell 可用 `curl.exe`。

```sh
curl --fail --location --output plugin-view.ts https://raw.githubusercontent.com/rzx007/Vykor/7824a164d2d0b243452ba95718d5a09fcf615120/packages/plugin-view/src/index.ts
```

随源码保留 Vykor 的 MIT 许可和署名。 [宿主许可](https://github.com/rzx007/Vykor/blob/7824a164d2d0b243452ba95718d5a09fcf615120/README.md#license) · [同提交的许可文本](https://github.com/rzx007/Vykor/blob/7824a164d2d0b243452ba95718d5a09fcf615120/examples/plugins/sidebar-workbench/LICENSE)

保存 `page.mjs`。连接成功后，宿主返回位置和当前视图可用的能力。

```js
import { connectDesktopHost } from "./plugin-view.ts";

const status = document.querySelector("#status");
connectDesktopHost()
  .then(async (host) => {
    const { placement } = await host.host.describe();
    status.textContent = `已连接到 ${placement}`;
  })
  .catch((error) => {
    status.textContent = error.message;
  });
```

保存 `build-page.mjs`。脚本将构建好的页面脚本内联到声明所指的 `ui/workbench.html`。

```js
import { mkdir, readFile, writeFile } from "node:fs/promises";

const bundle = await readFile("page.bundle.js", "utf8");
const script = bundle.replace(/<\/script/gi, "<\\/script");
await mkdir("ui", { recursive: true });
await writeFile("ui/workbench.html", `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<title>我的工作台</title>
<p id="status" role="status">正在连接桌面…</p>
<script>${script}</script>
</html>`);
```

使用 Node.js 在插件根目录执行以下命令。`npm exec` 临时使用固定版本的构建工具。

```sh
npm exec --yes --package=esbuild@0.25.12 -- esbuild page.mjs --bundle --platform=browser --format=iife --target=es2022 --outfile=page.bundle.js
node build-page.mjs
```

打包根清单、`ui/desktop.json`、构建后的 HTML 和许可证。按[验证与交付](verification.md#打包)检查归档。页面在已批准的 Vykor 桌面窗口里连接宿主。

## 会话、输入框和外观示例

- 在 `composer.above`、`composer.toolbar.left` 或 `composer.toolbar.right` 声明按钮，用 `icon` 和 `targetId` 打开同插件的隔离视图。桌面主页面的插件 React 组件已停用，`nativeComponent` 授权不会启用它。参照[会话记录助手](https://github.com/rzx007/Vykor/tree/7824a164d2d0b243452ba95718d5a09fcf615120/examples/plugins/session-records)和[输入框声明](https://github.com/rzx007/Vykor/blob/7824a164d2d0b243452ba95718d5a09fcf615120/examples/plugins/session-records/ui/desktop.json)。
- 在视图的 `capabilities` 和根清单的 `permissions.desktop` 声明实际使用的 `session.readSummary`、`session.readContent`、`navigation.revealMessage` 或 `composer.insert`。定位需要同时有正文权限，追加草稿需要用户确认。切换会话后从第一页读取，弃用旧分页游标。
- 侧栏状态与窗口上下文可参考[侧栏创作工作台](https://github.com/rzx007/Vykor/tree/7824a164d2d0b243452ba95718d5a09fcf615120/examples/plugins/sidebar-workbench)。起始页造型、全局浮窗、主题和品牌可直接复制[狐狸桌面模板](../templates/desktop-visuals/README.md)。
