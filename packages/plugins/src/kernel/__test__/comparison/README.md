# 进程通信和清理对照

`chord.mjs` 只在显式设置 `VYKOR_CHORD_MODULES` 时由打包测试替换底层通道。两端仍执行同一份分发和注册逻辑。`cordis.mjs` 单独检查异步清理完成顺序。命令和实测结果见[内核说明](../../README.md)。
