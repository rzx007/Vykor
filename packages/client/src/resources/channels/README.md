# 渠道

[channel-resource.ts](./channel-resource.ts) 提供 `client.channels`。CLI 和 Desktop 主进程使用已有管理连接读取投递和运行状态、管理飞书接入及允许名单。

daemon 保存接入记录、运行连接、投递结果和配对状态。调用方展示结果，CLI 与 Desktop 各自生成用于扫码的二维码。新增渠道请求放本目录，传输测试放在 [__test__/](./__test__/channel-resource.test.ts)。
