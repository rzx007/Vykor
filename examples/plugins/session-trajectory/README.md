# 会话轨迹

在桌面会话的「轨迹」标签中浏览用户消息、助手回复和工具调用。顶部按记录顺序定位，列表以用户消息分组。搜索当前已加载的记录，选择工具可查看状态、公开参数和结果，也可定位到对话中的原消息。

## 安装

在仓库根目录执行下面的命令，生成可导入的 `apps/desktop/out/examples/session-trajectory.zip`。

```sh
node examples/plugins/session-trajectory/build.mjs
```

在桌面打开「插件 → 添加扩展 → 导入插件包」，选择 ZIP 并批准桌面显示、阅读会话内容和定位原消息。打开一个会话后，点击「对话」旁的「轨迹」。

## 数据从哪里来

宿主按授权分页返回当前会话可读的记录。插件收到会话更新后重新读取，选择工具时才请求详情。宿主过滤内部字段，并为截断的内容提供标记。顶部轨道表示记录顺序，插件接口目前没有真实调用耗时、历史工具 Schema、子调用关系或内部上下文。

[根清单](.vykor-plugin/plugin.json)指向[桌面声明](ui/desktop.json)。页面布局和样式在 [trajectory.template.html](trajectory.template.html)，交互与读取逻辑在 [trajectory.ts](trajectory.ts)。修改后重新构建离线页面和 ZIP。
