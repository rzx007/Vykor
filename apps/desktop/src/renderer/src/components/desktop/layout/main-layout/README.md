# 主界面布局

主界面组合入口、上下文和面板切换。

## 放置边界

侧栏、会话状态和工具面板分别放入对应子目录，避免主入口继续膨胀。

组件、模型、类型和 hook 按本功能共同维护。测试、测试辅助文件和基准测试统一放在同级 `__test__`，沿用被测功能的文件名。

## 主要文件

- [main-layout.tsx](main-layout.tsx)
- [main-layout-context.ts](main-layout-context.ts)
- [workbench-navigation.ts](workbench-navigation.ts) 把来源、插件和贡献 ID 交给同一条工作台路由。重复点击将焦点交还给已打开的页面。
- [workbench-page.tsx](workbench-page.tsx) 在主区域加载已批准的工作台。同一连接暂时无法读取目录时，工作台保留输入，隐藏页面并暂停 SDK。目录恢复后可以继续编辑。用户确认重新加载才会换到新版本。停用工作台或切换连接会关闭旧页面。
- [index.ts](index.ts)

## 子分类

- [会话状态提示](conversation-status/README.md)：主界面的会话运行状态及其展示模型。
- [主界面侧栏](sidebar/README.md)：项目和会话列表、项目菜单、展开状态与侧栏宽度。
- [工具面板容器](utility-panel/README.md)：工具标签、打开请求、面板状态和运行时缓存。

## 维护约定

新增独立子功能时同步补充 README 和父级导航。移动文件时更新导入、动态导入与测试 mock，不保留旧路径转发文件。完整规则见 [Desktop 协作约定](../../AGENTS.md)。

全文搜索的消息定位目标由 MainLayout 短期保存，只包含目标聊天、消息 ID 和关键词；聊天加载完成后由 ConversationFind 消费。普通会话导航清除该目标，消息和持久化存储不保存查找状态。

侧栏和工具面板继续由 `react-resizable-panels` 执行拖动、方向键、Home/End 和 Enter 操作。共享分隔条不显示操作说明浮层，保留可访问名称和焦点反馈；拖动时按 Escape 恢复拖动前的布局并结束调整。侧栏双击回到本次打开时的已存宽度；工具面板双击优先恢复上次实际拖动前的完整分栏比例，没有该记录时使用当前聊天已保存的展开比例。恢复只调用分栏库的尺寸命令，不另建宽度存储；临时拖动记录随分隔条卸载或切换聊天清除。

主窗口挂载[浏览器页面层](../../tools/browser/browser-page-layer.tsx)，切换会话时网页实例留在原位。主进程发来的开页请求带有会话 ID，面板控制器按目标会话决定在前台打开还是在后台创建。
