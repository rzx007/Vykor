# 渠道

[channel-resource.ts](./channel-resource.ts) 提供 `client.channels`。CLI 和 Desktop 可信主窗口使用获准连接读取运行状态、管理飞书接入及允许名单。

启动扫码前，先用 `feishuRegistrationStatus` 读取后台登记实例和当前尝试编号。用这些值和新生成的请求编号调用 `startFeishuRegistration`。回包丢失后，调用 `getFeishuRegistrationRequest` 核对原请求。取消时提交该实例和原请求受理后的尝试编号。

daemon 保存接入记录、运行连接、投递结果和配对状态。调用方展示结果，CLI 与 Desktop 各自生成用于扫码的二维码。新增渠道请求放本目录，传输测试放在 [__test__/](./__test__/channel-resource.test.ts)。
