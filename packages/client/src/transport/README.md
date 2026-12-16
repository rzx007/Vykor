# HTTP 与事件流传输

实现 HTTP 请求、协议握手和 SSE 事件连接。

## 主要文件

| 文件 | 主要导出 |
| --- | --- |
| [http-client.ts](./http-client.ts) | `VykorClient` |
| [http-transport.ts](./http-transport.ts) | `HttpTransportOptions`、`HttpRequestOptions`、`RawRequestOptions` |
| [index.ts](./index.ts) | 统一导出本分类的类型与函数 |
| [sse-transport.ts](./sse-transport.ts) | `SseStreamOptions`、`SseRawFrame`、`parseRawSseFrame` |

## 入口与处理步骤

主要入口或定义见 [index.ts](./index.ts)。

发送请求前完成协议版本检查，再执行 HTTP 或事件流连接，把响应与连接错误交给上层。

`SseTransport.stream` 将解析后的 JSON 和原始帧交给 `decode`。资源层可以按帧的 `event` 名称区分控制通知和业务事件，并检查可选的 `id`。是否重新获取会话快照由状态同步流程决定。

空闲超时只计等待网络数据的时间。上层消费帧或读取恢复快照期间暂停计时，继续读取时重新开始，心跳仍可重置计时。

## 状态放在哪里

`HttpTransport` 缓存协议握手结果并持有请求配置；daemon 保存 Session 与 Run 等持久记录。订阅状态由调用方的同步控制器维护。

## 新代码与测试

与本目录职责一起修改的代码放在这里；跨分类的公共入口由上层目录组织。

测试位于 [`__test__/`](./__test__)；只覆盖下级分类的测试放在对应分类的 `__test__/`。
