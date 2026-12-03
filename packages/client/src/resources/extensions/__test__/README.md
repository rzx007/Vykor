# 扩展读取测试

`desktop-extension-resource.test.ts` 从公开 SDK 验证资源 URL、目录修订、精确字节及请求取消。真实 Chrome 验收复用[浏览器 SDK 夹具](../../../../../../tests/browser-client/README.md)。

`plugin-app-resource.test.ts` 从公开 SDK 验证操作在派发前固定请求标识、数据及版本，并拒绝与原应用或版本不符的回执。
