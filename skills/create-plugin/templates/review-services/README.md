# 待复核服务和消息菜单

这是两个可分开发送的纯 JavaScript 插件。需要支持插件清单 v3、后台服务和 Electron 页面连接的受信宿主，尚无正式版版本号。只安装已审核的本地包。独立进程仍能使用系统接口。

- `review` 的 `service.mjs` 在第一次获准查询时加载。它只检查自有存储里有没有记录。
- `review-menu` 的 v3 根清单在 `views.review` 声明会话视图及服务依赖。`review.html` 连接后订阅消息动作，只有收到布尔值才展示业务结果，选择取消就清空。
- 两包各自保留 `.vykor-plugin/plugin.json` 和同一份 `contract.json`。修改方法或返回结构时发布新契约主版本，并分别更新双方。

## 在独立目录发布

在 create-plugin 目录用 PowerShell、Node.js 24 和 tar 执行下列命令。生成类型这一行可省略。归档用于传递，宿主安装解包后的本地目录。

```powershell
$work = Join-Path ([IO.Path]::GetTempPath()) ("vykor-author-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $work | Out-Null
$release = Join-Path $work "release"
New-Item -ItemType Directory -Path $release | Out-Null
foreach ($name in "review", "review-menu") {
  Copy-Item -Recurse -LiteralPath "templates/review-services/$name" -Destination $work
  node scripts/plugin-types.mjs "$work/$name" "$work/$name.d.ts"
  tar -cf "$work/$name.tar" -C $work $name
  tar -tf "$work/$name.tar"
  tar -xf "$work/$name.tar" -C $release
}
Write-Output $release
```

可把生成的声明放到自己的编辑器项目。页面使用 `Views["review"]`，后台使用 `Backend`。类型工具读取作者自己的文件，不导入插件。生成结果覆盖服务方法、依赖和页面动作，运行时仍以宿主校验为准。

## 安装和授权

在可信宿主中分别预览两个目录，按预览摘要安装，核对后台启动、桌面渲染和读取会话内容的许可。另行批准两条依赖。

| 调用方及别名 | 指定实现及方法 | 范围 |
| --- | --- | --- |
| example.local-review 后台的 storage | vykor.storage 的 storage.has | ownStorage，仅本插件的数据 |
| example.review-menu 的 review 页面，别名 review | example.local-review 的 review.has | visibleMessage，仅本次选中的可见消息 |

后台在 manifest 中用 `"storage": "vykor.storage@1"` 声明内置存储。平台会展开该契约的全部公开方法。页面对另一个插件的 `review` 依赖继续使用对象声明，并明确列出契约、schema 文件和方法。

目录里的样本不含写入入口。由受信测试宿主在独立数据目录中准备一条记录，另一条留空。从助手消息菜单点击「待复核」应分别显示「待复核」和「无需复核」。单独批准安装不会显示动作。重新授权后重新点选消息，旧展示和旧函数不能复用。浏览器离线页面缺少受信通道时不展示动作。
