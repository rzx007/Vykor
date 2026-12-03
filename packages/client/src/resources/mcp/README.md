# MCP 配置与授权

[mcp-resource.ts](./mcp-resource.ts) 提供 `client.mcp`。管理连接可查询或编辑 MCP 配置，核对运行中的会话连接，并启动和查询 OAuth 授权。

daemon 保存全局配置、授权凭据和操作结果。配置写入回执分别报告是否保存、凭据是否移除和运行连接更新失败。调用方可继续通过同一连接读取实际状态。Desktop 与 CLI 各自负责打开系统浏览器或收集回调。

`watchLogin` 接收 daemon 持续推送的授权进度。连接中断后可以用原操作 ID 查询当前结果。新增 MCP 请求放本目录，传输和事件测试放在 [__test__/](./__test__/mcp-resource.test.ts)。
