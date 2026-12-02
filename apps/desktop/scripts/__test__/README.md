# 桌面脚本回归测试

`verify-office-packaging.test.mjs` 在临时目录运行真实打包检查，验证宿主自己的 OfficeCLI 许可证及错误许可证的拒绝结果。不启动桌面界面，不需要插件目录或真实程序。

入口为 `node --test apps/desktop/scripts/__test__/verify-office-packaging.test.mjs`。新增桌面发行脚本的测试放这里。

`workspace-boundaries.test.mjs` 验证桌面各进程可导入的工作区入口，以及已退役依赖的拒绝规则。入口为 `node --test apps/desktop/scripts/__test__/workspace-boundaries.test.mjs`。

`pty-cleanup.windows.test.mjs` 在 Windows 上运行真实 node-pty 和独立宿主进程，覆盖启动立即取消、就绪后取消、父孙进程、重复取消、自然退出后清理，以及 helper 启动时目标先退出。每例分别核对取消请求已派发、PTY 确认退出、父孙进程消失和宿主自行结束；自然退出例让根进程先退出，并在宿主仍存活时核对剩余子进程已经结束。真实活进程的控制台读取失败仍必须可见。其它系统跳过这些 Windows 专项用例。

入口为 `node --test apps/desktop/scripts/__test__/pty-cleanup.windows.test.mjs`，也随 `pnpm --filter @vykor/desktop test` 执行。同上层 `pty-cleanup-fixture.mjs` 只准备测试进程和延迟真实 helper 的故障，不替代 node-pty 的创建、取消或退出路径。临时 PID 状态放在各例独占的系统临时目录；可用 `VYKOR_PTY_EVIDENCE_DIR` 指定现有目录保存每例退出证据，或用 `VYKOR_PTY_MODULE` 指向待核验的提取包。默认验收桌面实际安装的依赖，不启动桌面、浏览器、构建或端口。
