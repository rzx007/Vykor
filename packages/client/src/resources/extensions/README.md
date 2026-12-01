# 扩展读取资源

`desktop-extension-resource.ts` 实现公开的 `client.desktopExtensions`。它用普通凭据访问 daemon，沿用 HTTP 协议握手、错误和可取消的 SSE 传输。获取目录后，客户端把安装范围、包摘要、目录修订和资源 ID 原样传回。资源解码用浏览器自带的 Base64 接口，返回 `Uint8Array`。

目录请求和回包核对 `DESKTOP_CATALOG_VERSION`，避免新旧输入框插槽格式混用。获准的原生 React 组件仍通过同一个带修订的资源入口读取，必须同时获准 `desktop:nativeComponent`；管理读取不作为回退。

daemon 保存安装状态及权限。SDK 订阅首先给出当前修订，再给出变化；调用方收到修订或断线后暂停旧目录授权，并在新连接上重新核实。测试放在 [__test__/](./__test__/README.md)。
