# 终端资源

管理连接通过 `client.terminal` 创建和关闭终端、发送输入、调整尺寸和读取输出。终端使用 daemon 上的项目或会话目录。`subscribeEvents` 通过持续的 HTTP 响应接收输出和退出事件。断线后按终端标识重新读取输出，`after` 可指定从哪个输出序号继续。

daemon 持有进程、终端状态和输出。SDK 发送写请求一次，返回 daemon 的回执。回包丢失时由调用方核对当前终端列表或原终端输出。新增终端 HTTP 方法放在 [terminal-resource.ts](terminal-resource.ts)。测试放在 [__test__/](__test__/README.md)。
