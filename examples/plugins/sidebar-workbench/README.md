# 侧栏创作工作台

从桌面侧栏打开一页便笺，可在「便笺」和「显示设置」间切换。点「保存」后，内容和行距偏好写入当前工作台的私有状态。离开再打开会重新加载页面，并读回当前版本已保存的值。更新插件后，新版从空白便笺开始。目录暂时不可用时，已打开页面会保留未保存的输入。

在仓库根目录执行下面的命令，生成可导入的 `apps/desktop/out/examples/sidebar-workbench.zip`。

```sh
node examples/plugins/sidebar-workbench/build.mjs
```

1. 在桌面选择「插件 → 添加扩展 → 导入插件包」，选择 ZIP 并确认桌面显示权限。
2. 在左侧栏已有导航项下方点「创作工作台」，或者用 Tab 聚焦该按钮后按 Enter。页面内的两个标签由插件自己管理。
3. 点标题栏「关闭工作台」或页面内的「关闭此页」返回桌面。重复点击当前侧栏入口会聚焦已打开的页面。

[根清单](./.vykor-plugin/plugin.json)指向 [ui/desktop.json](./ui/desktop.json)。页面的 `navigation.position` 为 `sidebar`，侧栏和主区域共用 `title`。侧栏图标可以选 `layout-dashboard`、`panels-top-left` 或 `book-open`。这个示例只申请桌面显示权限。即使从会话切入，也只获得窗口上下文。

界面在 [workbench.template.html](./workbench.template.html)，交互与 SDK 调用在 [workbench.ts](./workbench.ts)。修改后重新构建，打包好的离线页面位于 [ui/workbench.html](./ui/workbench.html)。
