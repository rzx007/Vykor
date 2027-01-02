# 桌面扩展

桌面侧栏工作台、会话标签、输入框按钮和全局外观使用 `views`。会话标签或右侧面板要接收工具结果或调用工具时，在对应页面条目添加 `mcpApp`。[MCP Apps 接入](plugin-apps.md)

## 声明一个侧栏工作台

在插件根目录保存 `.vykor-plugin/plugin.json`。HTML 路径相对于插件根目录。

```json
{
  "schemaVersion": 3,
  "id": "example.my-workbench",
  "name": "我的工作台",
  "version": "1.0.0",
  "views": {
    "workbench": {
      "slot": "main.page",
      "title": "我的工作台",
      "entry": "./ui/workbench.html",
      "navigation": { "position": "sidebar", "icon": "layout-dashboard" }
    }
  }
}
```

宿主根据页面声明请求 `desktop:render`。批准后，用户从桌面侧栏打开隔离页面。

## 下载本页文件

需要导出文件时，给相应页面添加 `"permissions": ["files.download"]`。用户批准后，在点击事件中调用 `host.files.download({ filename: "report.csv", blob: new Blob([csv]) })`。也可使用带 `download` 属性的本地 Blob 链接。保持页面离线，避免传入远程地址或本地路径。宿主只确认请求已接收，保存结果由用户在下载中心查看。

## 获取 SDK 并构建离线页面

从本技能的 `assets/plugin-view/index.mjs` 复制浏览器入口到工程，保存为 `plugin-view.mjs`。宿主提供 `window.vykor.connect()`，连接随页面关闭或授权撤销而结束。

保存 `page.mjs`。连接成功后，宿主返回位置和当前视图可用的能力。

```js
import { connectDesktopHost } from "./plugin-view.mjs";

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

打包根清单、构建后的 HTML 和许可证。按[验证与交付](verification.md#打包)检查归档。页面在已批准的 Vykor 桌面窗口里连接宿主。

## 会话、输入框和外观示例

- 在 `composer.above`、`composer.toolbar.left` 或 `composer.toolbar.right` 声明按钮，用 `icon` 和 `targetId` 打开同插件的隔离视图。桌面主页面的插件 React 组件已停用，`nativeComponent` 授权不会启用它。参照[会话记录助手](https://github.com/rzx007/Vykor/tree/7824a164d2d0b243452ba95718d5a09fcf615120/examples/plugins/session-records)和[输入框声明](https://github.com/rzx007/Vykor/blob/7824a164d2d0b243452ba95718d5a09fcf615120/examples/plugins/session-records/ui/desktop.json)。
- 在视图的 `capabilities` 和根清单的 `permissions.desktop` 声明实际使用的 `session.readSummary`、`session.readContent`、`navigation.revealMessage` 或 `composer.insert`。定位需要同时有正文权限，追加草稿需要用户确认。切换会话后从第一页读取，弃用旧分页游标。
- 侧栏状态与窗口上下文可参考[侧栏创作工作台](https://github.com/rzx007/Vykor/tree/7824a164d2d0b243452ba95718d5a09fcf615120/examples/plugins/sidebar-workbench)。起始页造型、全局浮窗、主题和品牌可直接复制[狐狸桌面模板](../templates/desktop-visuals/README.md)。
