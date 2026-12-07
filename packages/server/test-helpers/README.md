# 共享测试夹具

为包内与跨包测试提供可控 Agent、插件应用宿主和安装包夹具。

## 入口与流程

测试从本目录创建受控 Agent、应用测试宿主或 Electron 替身，注入被测服务并在结束后释放资源。

## 状态归属

模拟消息、事件和调用记录保存在夹具实例中；临时资源由使用夹具的测试负责清理。

## 主要文件

| 文件 | 主要接口或用途 |
| --- | --- |
| [hosted-agent.ts](./hosted-agent.ts) | `hostedAgentFixture`、`hostedAgentFactory` |
| [plugin-archive-fixture.ts](./plugin-archive-fixture.ts) | `zipPluginFixture` 从文本文件生成用于安装测试的 ZIP |
| [plugin-app-electron.mts](./plugin-app-electron.mts) | 内部辅助实现 |
| [plugin-app-harness.ts](./plugin-app-harness.ts) | `pluginAppHarness` |

## 测试与维护

多个测试共用的夹具留在这里，某个分类专用的辅助函数放入该分类的 `__test__/`。

插件应用夹具用公开 `@rzx/client` 查询协议能力和管理会话，并用同一 SDK 的 `HttpTransport` 向隔离测试 daemon 发送带鉴权的插件应用和历史读取请求。

本目录是测试支持代码；测试用例放在各被测分类的 `__test__/`，跨包组合测试放在仓库 `tests/`。

官方插件源码由 `vykor-plugins` 仓库维护。Excalidraw 的真实插件兼容性夹具要求显式提供 `VYKOR_OFFICIAL_PLUGINS_DIR`，指向已构建的官方插件目录；普通宿主测试不依赖该仓库。此变量仅用于测试，不影响客户端安装来源或运行数据。

Electron 夹具沿用 `hostedAgentFactory` 绑定真实 Agent 与宿主；Excalidraw 模型步骤先通过 ToolSearch 取得工具，再创建画板，保留生产环境的工具发现和授权流程。
