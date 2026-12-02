# 桌面供应商设置

`ipc.ts` 注册供应商配置入口，`provider-service.ts` 通过主进程持有的管理连接调用 `client.providers` 和 `client.auth`。`provider-defaults-ipc.ts` 注册默认模型与连接验证入口，`provider-defaults-service.ts` 读取 daemon 给出的默认选择、模型和验证记录。

手动验证提交供应商和模型。daemon 使用自己的凭据核对模型并返回结果。切换后台连接后从新目标读取有效的验证记录。

保存推理强度和切换默认模型提交读取时的版本，daemon 核对模型能力和编辑冲突。切换入口在 [session-service.ts](../session/session-service.ts)，保存后从同一连接刷新会话可用模型。

断开或删除时，桌面提交确认窗口看到的默认模型版本和替代选择。写请求只发送一次。回包丢失时，主进程从原连接读取实际状态，确认不了的操作会显示待核对。

供应商设置的页面输入和快照类型放在 `src/shared`，主进程调用逻辑放在本目录，新测试放在 `__test__/`。
