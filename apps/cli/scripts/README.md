# CLI 构建脚本

开发入口和 [build.ts](../build.ts) 都调用 [build-plugin-worker.mjs](./build-plugin-worker.mjs)。它用 Bun 把[插件进程入口](../../../packages/plugins/src/kernel/worker-entry.mjs)和依赖打包为 CLI 目录下的 `dist/plugin-worker.mjs`。启动后台时由 [plugin-worker-path.ts](../src/commands/plugin-worker-path.ts) 定位产物。这里放构建步骤，运行期的状态和授权由服务端管理。
