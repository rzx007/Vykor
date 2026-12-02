# 桌面浏览器

- [ipc.ts](./ipc.ts) 处理标签页绑定和批注。它从 IPC 发送者识别所属窗口。
- [browser-bridge.ts](./browser-bridge.ts) 在后台声明浏览器桥接能力后，从桌面主进程连接本机后台的私有事件流。每次操作单独发送审批和结果。桌面和后台从同一份私有消息契约读取截图、开发检查结果和键入文本的上限。桌面发现结果超限时只回传简短错误，后台也会拒收超限回包并结束对应请求。事件流继续处理其他请求。断流时取消请求并停止开发诊断。
- [browser-agent-service.ts](./browser-agent-service.ts) 保存标签页归属、当前页版本、元素和站点授权。它按顺序执行浏览器操作。每次请求固定已核实的[窗口会话引用](../session/window-session-bindings.ts)、标签页和页面版本。审批前、等待键鼠交接后、派发前与读回时重新核对。元素和开发诊断随原绑定失效。
- [browser-developer-inspector.ts](./browser-developer-inspector.ts) 执行固定的开发检查并保存诊断采集状态。[browser-annotation-controller.ts](./browser-annotation-controller.ts) 保存当前页面的用户批注。

后台发来的操作从桥接入口进入，传给浏览器服务执行。桥接代码向原连接和请求回传结果。绑定失效时，已确认尚未派发的操作记为未执行，可能已经派发的操作保留待核对。手动浏览、页面批注和本地 HTML/SVG 预览使用桌面自己的入口。新增动作放在浏览器服务或相应检查模块，私有消息类型放在服务端的浏览器工具目录。测试放在本目录的 `__test__/`。
