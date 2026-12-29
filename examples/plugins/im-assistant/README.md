# 聊天辅助台

这个离线 Native Plugin v3 示例把 `main.page` 作为侧栏入口。页面可以新建和切换本地聊天，调用获准的助手服务分析用户输入，也可以调用模型服务润色草稿。建议只显示在本页，采用草稿后仍要由用户检查和明确提交给助手。插件页面不连接聊天渠道，也不会替你发消息。宿主将请求发送给已配置的模型，可能产生费用。

根目录 `assistant.md` 提供助手服务使用的角色说明。页面的 `inject` 使用 `"assistant": "vykor.assistant@1?"` 和 `"model": "vykor.model@1?"` 可选声明，用户可以只批准其中一项或都不批准。缺少授权时相应按钮不可用。AI 授权由用户在插件管理页面配置，不再写入 `plugin-host.json` 的 `ai` 字段。宿主自动维护包摘要，包内容变更后需要重新批准。助手 `ask` 只传线程、新增的聊天片段和本次输入，角色指令由服务端从 `assistant.md` 读取。

取消请求、清空当前助手或切换聊天都会让旧请求的迟到结果失效。清空会调用 `reset`，每个新聊天使用独立线程 ID。页面列表和草稿只保存在内存中。宿主另外在本机明文保存每个线程最近 12 轮。示例重开后会创建新的线程，需在关闭前逐个清空不想保留的对话。生成的润色结果需要手动采用到输入框，不会自动请求助手或提交。

先生成供宿主加载的单文件 HTML，再运行插件包回归用例：

```sh
node examples/plugins/im-assistant/build.mjs
pnpm --filter @vykor/plugins exec vitest run src/components/__test__/im-assistant.test.ts
```

示例中的插件 AI 服务配置以[插件 AI 服务](../../../docs/native-plugin-authoring.md#插件-ai-服务)为准。安装与授权仅在支持该契约的可信本地宿主验证，示例本身不含账号、凭据或真实外部聊天服务。
