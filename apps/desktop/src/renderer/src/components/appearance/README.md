# 外观设置

此目录负责主题、颜色、字体、字号、减少动态效果和窗口材质偏好。外观设置入口为 `appearance-settings.tsx`，应用根部通过 `appearance-provider.tsx` 读取并应用设置。

「动效」中的「Agent 逐字输出动画」默认开启，保存后立即影响新增回复文字；减少动态效果优先，暂停动画但保留开关选择。消息通过 `useStreamingTextAnimation` 读取生效值，关闭时停止创建逐字动画节点。长回复不再按正文长度关闭动画，而是限制每条回复最多 512 个活动字符，淡入结束后回收节点；正文超过 4096 字符仍沿用合并刷新，不额外延迟真实输出。

- `appearance-preferences.ts` 定义默认值并校验已保存的数据；偏好保存在当前窗口的 `localStorage`，键名为 `vykor-desktop-appearance-v1`。
- `appearance-fonts.ts` 定义字体选项和后备顺序，检测固定本地字体是否可用；缺少已选本地字体时回到随应用携带的字体。
- `appearance-provider.tsx` 把偏好写入根元素的 CSS 变量。界面和文档预览读取 `--font-sans`，代码读取 `--font-mono`；终端和插件页面复用这些变量。聊天正文、用户消息和输入框独立读取 `--font-chat`，使用随应用提供的 Inter / Noto Sans SC，不随界面字体切换。
- `appearance-colors.ts` 负责从用户选择的颜色派生各界面表面的颜色。
- [startup-appearance.ts](startup-appearance.ts) 保存上次核对过的插件主题、品牌和静态起始图。启动时只读取当前数据来源的缓存，主窗口用它先画外观，插件照常在后台重新核对。
- [强调色](accent-color-picker.tsx)把预设和自定义取色放在同一行。输入与预设相同的色值会选中对应预设。
- [起始页造型](desktop-extension-settings.tsx)、[主题](appearance-theme-picker.tsx)和[应用内品牌](appearance-brand-picker.tsx)在「设置 → 外观」提供。三个区域共用[预览选择卡](appearance-choice.tsx)，将内置、我的和插件来源放在同一组。浮窗在对应插件详情打开。
- 主题预设可以提供浅色、深色的背景色和前景色，以及界面字体与代码字体。在[调色窗口](theme-color-dialog.tsx)点预览的背景或文字即可调整，点击「应用」或「另存为我的主题」时保存。撤销切换会恢复当时的预设和手调配色。个人主题卡片的菜单支持重命名和删除，撤销删除可找回主题。强调色、起始页造型和品牌独立选择。
- 「新建品牌」打开空白的侧栏预览窗口。插件品牌可从卡片菜单「以此新建」，个人品牌可从菜单编辑。点图标换图，填写名称后点击「保存并使用」。

默认界面字体使用随应用提供的 Inter / Noto Sans SC，平台字体和 `sans-serif` 兜底；默认代码按系统等宽字体、`monospace` 排列。旧的 `system` 标识继续代表默认字体，不迁移或清空保存值；界面显示为“默认（Inter＋Noto Sans SC）”，已明确选择的 Segoe UI 等偏好保留。修改默认界面字体时，同步更新 `../../assets/main.css`、`../../../index.html` 的启动画面、`../../../../document-preview/style.css` 和 [设计基线](../../../../../DESIGN.md)。消息阅读字体和排版见 [样式目录](../../assets/README.md)。既有字体选项的标识用于恢复保存值，不能随意改名或删除。

新增外观偏好应把默认值、读取校验、根变量应用和设置入口一起放在本目录；新增测试放在 `__test__/`。终端独立偏好和具体业务页面样式留在各自功能目录。
