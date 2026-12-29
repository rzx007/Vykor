# 插件页面入口

把 [index.mjs](./index.mjs) 随离线页面一起构建。它调用宿主注入的连接，页面的请求和订阅随连接关闭而释放。修改接口时与 [SDK 源码](../../../../packages/plugin-view/src/index.ts) 同步，接入步骤见[桌面扩展](../../references/desktop-extensions.md)。
