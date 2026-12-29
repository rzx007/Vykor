# 桌面 UI 扩展第三批实施计划

> 状态：已实施。2026-11-30 已在 Windows 桌面从侧栏打开离线工作台并验收。

用户安装包含工作台的插件后，从主窗口左侧栏点击「创作工作台」，在主区域打开页面。一个离线 HTML 负责自己的内部标签、设置和弹窗。宿主负责入口、路由、页面挂载和撤回。实现依赖[第一批](./2026-11-30-desktop-ui-extensions-batch-1.md)交付的贡献目录、资源读取、隔离页面及窗口能力，可以独立于[第二批](./2026-11-30-desktop-ui-extensions-batch-2.md)实施和验收。[设计中的声明示例及实施顺序](../specs/2026-10-28-desktop-ui-extensions-design.md)

## 声明和权威状态

在第一批的桌面贡献清单加入 `main.page` 的校验。每项声明稳定的插件内 `id`、`title`、包内 `html` 和 `navigation`。首个导航位置为 `sidebar`，入口与页面共用标题，图标走宿主支持的名称表。用于验收的离线包只包含下面这个位置。

```json
{
  "schemaVersion": 1,
  "slots": {
    "main.page": [
      {
        "id": "workbench",
        "title": "创作工作台",
        "html": "./ui/workbench.html",
        "navigation": {
          "position": "sidebar",
          "icon": "layout-dashboard"
        }
      }
    ]
  }
}
```

安装启停、版本、资源摘要和批准能力由第一批的后台目录与 Main 绑定确认。Renderer 复用第一批的目录身份 `sourceKey / pluginId / contributionId`。将这三个值序列化为 JSON 数组后作为一个路由参数交给 TanStack Router 编码，按当前目录查找。路由里只带查找键，安装版本和批准仍由 Main 确认。当前路由决定哪个入口选中，页面内部标签保存在自身 HTML。工作台默认绑定主窗口，示例用页面私有状态演示设置。工作区业务数据和 Agent 任务由各自获准的后台接口处理。

## 文件与任务

### 1. 从已核验的目录生成侧栏入口

- [x] 在第一批新增的 `packages/plugin-contracts/src/manifest/desktop.ts` 和 `packages/plugins/src/components/desktop.ts` 接上 `main.page`，把它纳入同一份已开放位置清单，`host.describe` 从该清单读取。沿用已有的插件内 ID 去重、资源解析和权限校验。`navigation.position` 只接受 `sidebar`，`navigation.icon` 按宿主图标表校验。错误定位对应声明项，资源路径仍走包内真实位置和摘要检查。
- [x] 扩展第一批的清单测试。断言合法工作台从原安装入口进入当前目录。分别用重复 ID、缺失 HTML、越界路径、未知导航位置、未知图标验证拒绝。两个插件使用相同贡献 ID 时，目录保留两个身份，侧栏点选各自的页面。
- [x] 在 `apps/desktop/src/renderer/src/components/desktop/layout/main-layout/main-layout.tsx` 读取第一批窗口根部的已核验目录，将可用工作台和打开回调传入同目录 `sidebar/sidebar.tsx`。沿用现有 `sidebar/sidebar-controls.tsx` 的 `SidebarNavigationButton`，放在已有导航条目之后，使用现有 Lucide 图标和键盘焦点样式。入口的选中状态从当前路由读取，用现有按钮传递 `aria-current`。
- [x] 扩展同目录 `sidebar/__test__/sidebar.test.tsx`。用同名工作台确认按钮按条目身份发出打开请求，鼠标和键盘都可打开，停用后的条目从列表移除，既有「便签」「定时任务」「插件」入口保持原有动作。

### 2. 用现有主区域打开和关闭页面

- [x] 新增文件路由 `apps/desktop/src/renderer/src/routes/_main.workbench.$contributionKey.tsx`。用唯一工作台路由挂载所有条目，通过 `MainLayout` 的主区域 `Outlet` 展示。链接参数只用于在当前目录定位。实际挂载通过第一批的 `apps/desktop/src/main/features/desktop-extensions/service.ts`、Renderer `components/desktop/shell/desktop-extensions/provider.tsx` 和同目录 `frame.tsx` 完成，由 Main 校验窗口、当前连接、安装版本和批准能力。首次点击时读取 HTML。当前页重复点击时聚焦已有工作台，保留其内部标签。侧栏打开和第一批 SDK `view.open` 调用同一入口。若同一路由组件切换到另一条目，先释放旧挂载，再打开新条目。
- [x] 按现有 `apps/desktop/electron.vite.config.ts` 的 TanStack Router 构建步骤生成 `routeTree.gen.ts`。宿主工作台标题区提供一个关闭入口，沿用现有按钮样式和焦点交互。标题栏关闭和 SDK `view.close` 共用关闭动作。仅当前挂载可触发关闭，成功后导航至 `/` 并替换当前历史项，由现有首页规则恢复当前会话或起始页。点击其他侧栏入口、后退或关闭都沿路由卸载清理页面。保留用户明确保存的私有配置。
- [x] 目录尚未就绪时显示加载状态。目录或资源读取失败时在当前路由显示失败和重试入口，等待后台确认条目状态。目录确认条目不存在、停用或来源已变化时，释放旧页面，替换导航到 `/`。连接切换时先清理旧挂载，再按新目录出入口。相同条目只在重新点击后从新连接加载。更新已打开页面沿用第一批固定版本和显式重载规则。
- [x] 新增 `apps/desktop/src/renderer/src/components/desktop/layout/main-layout/__test__/workbench-route.test.tsx`，使用实际 Router、侧栏和工作台路由。夹具只模拟目录和 IPC 回应。验证侧栏实际点击后主区域只挂载一个页面，重复点击聚焦、切回会话清理、历史回退后重新打开。延迟第一个条目的资源回应后打开第二个，旧回应不得挂到新页。覆盖目录加载和读取失败时保留路由、无效直达链接、切换连接后同名入口和停用清理。在有活动会话或切换项目的场景核对工作台只取得获准的窗口上下文。

### 3. 用离线页面验收完整路径

- [x] 在第一批新增的 `apps/desktop/tests/plugin-apps-electron/desktop-extensions-check.ts` 所用夹具中补一个单文件工作台，内含两个标签和一个仅在页面内生效的设置开关。沿用第一批的真实安装、后台目录、Main、preload 和 iframe。启动真实 Desktop，安装夹具，点侧栏打开，切内部标签，确认主区域与侧栏选中状态不变。再切到内置页、返回并从宿主关闭，检查旧 iframe、端口和绑定都已释放。用第一批夹具的页面实例与绑定断言核对隔离和每窗口页面限额。
- [x] 打开工作台后从真实插件管理入口停用，再以另一用例通过 daemon 插件管理接口卸载。核对左栏条目与主区域页面一并消失，旧请求没有访问资格。连接切换用例在新目录也提供同名工作台时延迟旧资源返回，断言旧页面不再挂载，点击新入口后才打开新来源。样式由用户查看，自动验收核对实际导航、键盘、隔离及清理。

## 验证和交付

先用现有构建生成路由树并运行受影响的定向测试。真实 Electron 验收应运行第一批的生产主窗口场景及本批新增的工作台用例，随后确认原会话入口仍可打开。

```powershell
pnpm --filter @vykor/desktop exec electron-vite build
pnpm --filter @vykor/plugin-contracts exec vitest run src/manifest/__test__/desktop.test.ts
pnpm --filter @vykor/plugins exec vitest run src/components/__test__/desktop.test.ts
pnpm --filter @vykor/plugin-contracts check-types
pnpm --filter @vykor/plugins check-types
pnpm --filter @vykor/desktop exec vitest run sidebar.test.tsx workbench-route.test.tsx
pnpm --filter @vykor/desktop typecheck
pnpm --filter @vykor/desktop test:plugin-apps-electron
pnpm check-docs
pnpm check:retired-ui
git diff --check
```

- [x] 在第一、二批均已交付的工作区中，使用仅声明工作台的插件验收正常开关、路由切换、无效资源和插件停用。用定向测试核对连接切换，记录实际结果。验收完成后更新作者指南和侧栏模块 README，将 `main.page` 标为已可用。

## 实施与验收记录

[创作工作台的声明](../../../examples/plugins/sidebar-workbench/.vykor-plugin/plugin.json)只包含一个 `main.page`。宿主从已安装且获准的目录生成入口，点侧栏时才读取 HTML。侧栏和 SDK 使用同一条路由，页面内部自行管理「便笺」和「显示设置」。从已有会话打开时，工作台取得窗口上下文与自己的私有存储。[示例和打包方法](../../../examples/plugins/sidebar-workbench/README.md)

| Windows 桌面操作 | 实际结果 |
| --- | --- |
| 从「插件 → 添加扩展 → 导入插件包」安装示例，进入已有会话，点「创作工作台」 | 安装时读取页面的请求数为零。点击后读取一次，主区域显示真实的隔离页面，侧栏选中对应入口。会话读取请求被主进程拒绝。 |
| 输入便笺，切换「显示设置」并保存，再点相同的侧栏入口 | 焦点回到原页面，页签、页面实例和资源读取次数均保持原值。 |
| 切回插件管理页，用窗口历史后退，再点标题栏关闭 | 旧子页面销毁，旧绑定不能读取私有状态。后退创建新页面并读回便笺和设置，关闭回到原会话。 |
| 键盘从侧栏打开，模拟一次资源读取失败，点击「重试」 | 在同一路由加载成功，页面内通过 SDK 关闭也回到原会话。 |
| 延迟资源响应并切出，再从管理页禁用、启用插件 | 迟到的页面没有出现。禁用后入口消失，启用后可重新点击打开。 |
| 打开工作台后输入未保存的便笺，模拟同一连接暂时无法读取目录，再恢复 | 工作台暂停宿主调用，恢复后仍是原页面，输入的便笺保持原值。 |
| 工作台升级后取消重载，再把安装包回退到原版 | 旧页面仍显示未保存的草稿，但已不能读取私有状态。侧栏打开的工作台提示「重新加载工作台」。确认后旧页面释放，新页面可以读取上次保存的便笺。 |
| 从后台更新已打开的包，先取消重载，再确认换版并卸载 | 旧绑定失效。点「加载新版本」会提示草稿丢失，取消保留原页面和便笺，确认才创建新页面。新版从空白便笺开始，可以保存自己的内容。卸载后侧栏入口和页面一起消失，返回原会话。 |

验收使用隔离数据目录，预置离线会话。自动选择本地 ZIP 后，安装确认、侧栏、页面加载、键盘操作、保存和关闭都走正式桌面代码。请求失败和延迟由用例注入，更新与卸载通过真实后台插件管理接口触发。[Windows Electron 用例](../../../apps/desktop/tests/plugin-apps-electron/workbench-check.ts)

审核后修订了页面切换时的处理。同一连接从工作台 A 切到 B 时，先释放 A 再挂载 B。同来源重新连接后，主进程核对打开请求获准时的连接，历史记录和迟到的 SDK 回复都不能自动打开新连接上的页面。不同插件的同名条目、目录错误、无效直达链接与跨连接迟到回复由主进程和[实际路由定向测试](../../../apps/desktop/src/renderer/src/components/desktop/layout/main-layout/__test__/workbench-route.test.tsx)覆盖。

定向检查共通过 89 项，其中契约、加载器、后台安装和主进程 45 项，桌面路由、侧栏和既有扩展组件 44 项。契约包、插件包和桌面类型检查通过。只重跑工作台时，可在仓库根目录执行 `pnpm --filter @vykor/desktop test:desktop-extensions-electron --workbench-only`。

最终桌面构建一次连续通过安装、重启、会话、工作台四个 Electron 场景。另行回归旧 MCP Apps 时，首轮文本检查器等待工具结果超时，复跑通过。第二轮便笺用例查询操作回执返回 404，使用相同构建单独重跑通过。旧套件的各场景均取得通过结果，整套联跑仍有偶发失败。
