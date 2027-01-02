# 下载中心

[application.ts](../../application.ts) 为每个桌面配置创建一个下载中心。下载期间标题栏显示任务数，也可从「视图 → 下载中心」查看历史。界面调用 [预加载接口](../../../preload/desktop-api.ts)，[ipc.ts](ipc.ts) 在主窗口核实请求。插件和网页不能读取历史或操作其他下载。

- [browser-downloads.ts](browser-downloads.ts) 接收内置浏览器分区中属于主窗口的网页下载，沿用 Chromium 的原请求和登录状态。
- [plugin-downloads.ts](plugin-downloads.ts) 接收[插件页面服务](../desktop-extensions/service.ts)核实的下载。可信窗口为文件创建临时 Blob 地址，主进程只接收该窗口本次创建的地址。页面释放会取消尚未选定目标的下载。选定目标后，安装身份、权限或连接失效仍会取消传输。
- [download-center.ts](download-center.ts) 持有原生下载对象，按 Electron 事件更新进度。结束时将最近 100 条记录写入桌面配置目录的 `download-history.json`。只有主进程保存成功下载的本地路径，历史不含请求地址和登录信息。清除记录保留文件，打开文件前需要确认。中断后需重新下载。

新增下载来源的校验放在各自的接入文件。状态转换、历史和退出确认的回归放在 [测试目录](./__test__/download-center.test.ts)。在桌面包运行 `pnpm test:downloads-electron`，可通过真实插件安装、浏览器和下载面板验收。
