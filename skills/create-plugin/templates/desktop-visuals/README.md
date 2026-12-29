# 狐狸桌面模板

这个纯界面插件提供起始页图片、会眨眼的 Canvas 狐狸、计时器浮窗、陶土配色和侧栏品牌。四个位置都在 [根清单](.vykor-plugin/plugin.json) 的 `views` 中声明，路径相对于插件根目录。此示例的市场条目要求 Vykor `>=1.2.35`。

复制整个目录（含 `.vykor-plugin`），为自己的插件修改根清单的 `id`、`name` 和 `displayName`。这些 HTML 已是离线单文件。在复制后的目录运行以下命令即可打包。

```sh
tar -czf ../desktop-visuals.tar.gz .vykor-plugin ui LICENSE
```

在桌面打开 **插件 → 添加 → 导入插件包**，确认桌面显示权限，在 **插件 → 已安装 → 狐狸桌面** 查看显示位置和打开计时器；到 **设置 → 外观** 选择造型、主题和应用内品牌。打开新对话可看到选定造型。切换页面后计时器仍显示，关闭浮窗结束该实例。

需要读取区域大小或保存视图状态时，按 `create-plugin` Skill 的 `references/desktop-extensions.md` 获取 `@rzx/plugin-view` 并构建离线 HTML。调用 `connectDesktopHost()` 建立连接后，通过 `host.host.describe()` 查看当前视图获准使用的接口。
