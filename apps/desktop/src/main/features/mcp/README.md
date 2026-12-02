# 桌面 MCP 设置

`ipc.ts` 接收设置页请求。`mcp-service.ts` 通过当前已认证的 daemon 连接读取、导出和修改配置，写入结果从同一连接读取。配置文件、凭据和活动会话的连接由 daemon 管理。

桌面负责在系统浏览器打开 OAuth 授权页面，维护窗口与正在观察的授权操作的关联。新的后台调用放在 [MCP 管理资源](../../../../../../packages/client/src/resources/mcp/README.md)，系统交互和窗口处理放在本目录，新测试放在 `__test__/`。
