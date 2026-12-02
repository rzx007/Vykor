# 桌面终端

`ipc.ts` 接收窗口的终端创建、输入、尺寸和关闭请求。`terminal-service.ts` 通过主进程持有的管理连接调用 `client.terminal`，将持续收到的输出转发给订阅窗口。主进程读取桌面 Shell 偏好和机密变量，daemon 依照项目或会话的运行环境选择 Shell 并启动进程。

读请求可以在断线后重连。创建和输入等写请求只派发一次，回包丢失时界面显示待核对。窗口关闭或连接被替换时，主进程释放原订阅。本机 Shell 选择器复用 Node 探测函数。新增窗口操作放在本目录，HTTP 调用放在 [终端资源](../../../../../../packages/client/src/resources/terminal/README.md)，测试放在 [__test__/](__test__/README.md)。
