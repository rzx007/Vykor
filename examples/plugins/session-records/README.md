# 会话记录助手

在桌面会话中浏览获准的消息，展开工具的公开详情，或把一条消息引用到当前草稿。会话标签和右侧面板共用离线页面，分别保存自己的筛选条件。跟随会话的浮窗只申请摘要权限。

## 安装和使用

在宿主仓库根目录执行以下命令。它使用桌面应用已有的构建依赖，将 SDK 和页面打进一个 HTML，并输出可导入的 ZIP。

```sh
node examples/plugins/session-records/build.mjs
```

1. 从「插件 → 添加 → 导入插件包」选择生成的 `apps/desktop/out/examples/session-records.zip`，在权限预览中选择要开放的能力。
2. 打开已有会话。点头部「打开会话记录」进入记录标签，点输入框上方「打开记录面板」在右侧阅读。在输入框工具栏左侧选择记录模板，确认追加后继续编辑草稿。右侧计时器可直接开始或暂停，切换会话会显示各自的时间。
3. 在「插件 → 已安装 → 会话记录助手」调整每页记录数、发言者、行间距或引用前缀。在同一页打开「当前会话摘要」浮窗，返回对话后可看到该会话的摘要。
4. 从另一个会话打开记录，会看到它自己的内容与筛选。关闭视图后，可以从原入口重开。在插件页停用「会话记录助手」会撤下视图和入口。

## 声明和授权

根清单的 `components.desktop` 指向 [ui/desktop.json](./ui/desktop.json)。按钮的 `targetId` 引用同插件的视图。每个视图能做的事取决于自身 `capabilities` 和安装时批准的能力。

三个输入框位置也可以用 `component` 声明一个默认导出 React 组件的 JS 模块。[模板选择](./ui/templates.js)使用宿主提供的 `insertDraft(text)` 请求追加草稿，[计时器](./ui/timer.js)按 `sessionId` 保存各会话的计时状态。模块从 `react` 导入宿主的 React，包清单用 `nativeComponent` 声明会在桌面页面里执行代码。

| 能力 | 用户开放的信息或操作 |
| --- | --- |
| `session.readSummary` | 当前绑定会话的标题、状态、计数、时间和同步游标 |
| `session.readContent` | 分页消息和指定工具的公开详情 |
| `navigation.revealMessage` | 在对话里定位消息，同时要求正文权限 |
| `composer.insert` | 请求追加草稿，每次由用户确认 |

会话订阅通知页面重新读取。分页返回的 `nextCursor` 只用于当前绑定。会话或连接切换后从第一页重新读取。插件设置按来源共享，固定会话视图的筛选按视图和会话保存。

修改页面逻辑见 [records.ts](./records.ts)，界面结构见 [records.template.html](./records.template.html)。修改后重跑构建命令并重新导入。
