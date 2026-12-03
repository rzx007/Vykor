# 外部连接设置

连接渠道、飞书连接详情和配置弹层。可信主窗口经 `@rzx/client` 读取和改变 daemon 保存的渠道状态。界面负责生成二维码和去重提示，操作系统负责打开授权链接。

扫码开始前，页面读取当前库、后台登记实例及当前尝试编号，然后为开始请求生成固定编号。回包丢失时，页面查询原请求。后台明确未受理时，用户可以用原编号重试。关闭弹窗时，页面先核对未确认的原登记，再用实例和尝试编号取消仍属于该请求的扫码。

## 放置边界

外部渠道的设置界面放在这里，运行时消息收发不放进设置组件。

组件、模型、类型和 hook 按本功能共同维护。测试、测试辅助文件和基准测试统一放在同级 `__test__`，沿用被测功能的文件名。

## 主要文件

- [connections-settings.tsx](connections-settings.tsx)
- [connection-channel-row.tsx](connection-channel-row.tsx)
- [feishu-connection-dialog.tsx](feishu-connection-dialog.tsx)
- [channel-snapshot.ts](channel-snapshot.ts) 合并设置页使用的两项后台读取并记录已提示的序号。

## 维护约定

新增独立子功能时同步补充 README 和父级导航。移动文件时更新导入、动态导入与测试 mock，不保留旧路径转发文件。完整规则见 [Desktop 协作约定](../../AGENTS.md)。
