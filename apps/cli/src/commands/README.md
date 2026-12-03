# CLI 命令

渠道、插件和 MCP 命令经 SDK 的对应资源调用 daemon，交互和显示保留在 CLI。 [SDK 资源](../../../../packages/client/src/resources/README.md)

命令参数在这里转换为应用调用，普通入口由 ../program.ts 注册，状态由对应应用服务持有，结果返回终端。新增命令及所属 __test__/ 放在本分类。

`data-root.ts` 在初始化与写资格之前提前路由。语法为 `vk data-root inspect --from <完整旧根> --to <完整目标根>`、同参数的 `migrate`、`recover --journal <完整记录路径>`，以及无记录的 `recover --startup-lock`。home 与原始环境来自本机，Desktop 宿主位置来自已核对收据。inspect 不写磁盘；migrate 使用同一服务器协调入口，恢复按记录核对身份，不提供 force 或通用解锁参数。子进程使用同安装入口及首位目标参数。

`daemon session-access projects` 通过本机登记的实例连接查看项目 ID。`issue` 默认签发短期只读凭据，可用 `--prompt`、`--create`、`--controls` 分别授予发送、创建和运行控制操作。用 `--outside-project --create` 明确授权后台受管的项目外目录。`revoke` 按回执 ID 撤销。

用 `issue --desktop-extensions --origin http://127.0.0.1:4311` 授予指定网页来源读取已批准的扩展目录、资源和修订。省略 `--project` 时，签发的凭据不包含会话项目。
