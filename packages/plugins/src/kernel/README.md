# 插件服务内核

限可信包。可通过[daemon 的后台服务](../../../server/src/application/plugin-kernel/README.md)接入本地安装、授权和存储。Native Tool、页面和 Agent 保持原入口。

1. 测试宿主调用 `validateNativePlugin(root, { allowKernel: true })` 预检包和摘要，向 `dispatcher.ts` 的 `PluginKernel` 提交静态声明。宿主用 `grant` 明确指定后台依赖的提供方和别名，用 `connect` 为单个外部调用者批准服务和方法。清单本身不授予权限。
2. 分发器在内存中保存绑定、实例和等待关系。首次调用按必选依赖顺序启动，共享启动结果。只有 `activate` 完成且服务和方法齐全才可对外调用。失败时清理本次取得且未被共享的依赖。
3. `context.ts` 在模块所在进程创建 `ctx`。插件拿到的是绑定了当前授权的异步函数。调用经宿主核对身份和资源，复制参数，按原字段名把消息引用替换为资源键。返回前复核授权、实例和数据。消息归属与资源范围由 daemon 核对。
4. `disconnect` 撤销单个外部调用者，`revoke` 撤销一项依赖。停用先停止必选依赖的使用方，各实例逐个逆序执行清理。服务可用性订阅由实例持有。带修订的业务订阅由 `state.ts` 缓冲快照期间的更新，重复修订会忽略，跳号或缓冲溢出后重新读取快照。

`stop` 用于撤权与崩溃，立即中止。正常停用走 `drain`，先拒绝新外部请求，默认等待已受理请求两秒。清理函数逐个限时一秒，可继续访问此前已取得、仍获准且就绪的依赖。激活回滚、并发停用和退出确认共用同一次释放。

调用和生命周期规则放在分发器，作者接口和本地实现表放在上下文。`__test__/activation.test.ts` 检查启动与回收，样本见 [fixtures](./__test__/fixtures/README.md)。

## 独立进程与选型

宿主按实例选择 `localRuntime` 或 [process.ts](./process.ts) 的 `processRuntime`。后者用 Node `fork` 单独启动打包后的 [worker-entry.mjs](./worker-entry.mjs)。子进程只继承少量启动环境变量。先协商通信版本并核对本次启动标识，再加载同一份模块。后台独占连接，与 Native Tool 不共用消息。此处只做故障隔离，未限制操作系统访问。

[channel.ts](./channel.ts) 的每条连接分开记录等待结果和正在处理的请求。请求按方向和编号配对。子进程回调宿主时只提交本实例的授权引用、方法和数据，分发器从连接确定调用方。下游继承剩余时间和取消信号。断开连接会取消在途工作，丢弃迟到结果，退出确认后才释放实例。重新启动由宿主发起，不重放业务调用。

### Windows、Node 24.18.1 实测

`execution-matrix.test.ts` 在临时目录中用桌面已有的 esbuild 打包两个入口，启动实际子进程。三份插件源码、清单及契约的包摘要逐项相同。四组首次并发均只启动存储、收藏和整理助手各一次，十次请求中取消一次，另九次拿到预期布尔值。

| 整理助手 | 收藏 | 首次可用时子进程数 | 断链方式 | 再次订阅后 / 最终关闭后订阅数 |
| --- | --- | --- | --- | --- |
| 本地 | 本地 | 0 | 停止收藏实例 | 1 / 0 |
| 子进程 | 本地 | 1 | 终止整理助手进程 | 1 / 0 |
| 本地 | 子进程 | 1 | 终止收藏进程 | 1 / 0 |
| 子进程 | 子进程 | 2 | 终止收藏进程 | 1 / 0 |

主动取消返回 `cancelled`，单方撤权返回 `forbidden`，断链返回 `unavailable`。清理后在途请求和存活子进程均为零。两名消费者同时观察收藏的用例单独核对撤权后的订阅数从 2 降到 1，重新授权并重订阅后回到 2，另一方仍能调用，收藏进程号不变。这里测试的是依赖可用性订阅，带修订号的业务快照属于阶段 2。

### 复现

从仓库根执行。框架对照可以使用仓库外已有的依赖目录，也可以在新的临时目录用下面的命令准备。它们不进入项目依赖。

```powershell
pnpm --dir packages/plugins exec vitest run --config ../../vitest.config.ts src/manifest/__test__ src/kernel/__test__
pnpm --dir packages/agent-runtime exec vitest run --config ../../vitest.config.ts src/node/plugins/native-tools/__test__/tool-host.test.ts

$compare = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
npm install --prefix $compare --ignore-scripts "@earendil-works/chord@1.11.0" "@earendil-works/pi-schema@1.11.0" "cordis@4.0.0-rc.16" "@deepseek-ai/cordis@4.2.1"
$env:VYKOR_CHORD_MODULES = Join-Path $compare node_modules
pnpm --dir packages/plugins exec vitest run --config ../../vitest.config.ts src/kernel/__test__/execution-matrix.test.ts
node packages/plugins/src/kernel/__test__/comparison/cordis.mjs
Remove-Item Env:VYKOR_CHORD_MODULES
```

### 选择 Node IPC

同一套 8 项测试在两种通道上都通过。esbuild 打出的未压缩子进程入口分别为 11,682 字节（Node）与 1,652,209 字节（Chord）。这里只比较这两个入口，不代表桌面发行包大小。

两种通道都复用了同一个 `localRuntime`、授权表和测试场景。Node 方案沿用 Native Tool 的 `fork`、独立 IPC、最小环境和退出确认做法，新增双向请求配对。原 Tool Host 只接收工具响应，不能把服务回调塞进它的通道。

[Chord 对照](./__test__/comparison/chord.mjs)用 1.11.0 的 `ipcLink`、`host.get` 和远程方法承载请求及订阅变更。Chord 能配对调用，但双向调用要在同一 IPC 上分出两条有方向的逻辑连接，另建 host、principal、远程契约与服务登记。单方撤权仍由 Vykor 处理，不能撤销共享进程的整条连接。清理实例、订阅和确认进程退出也要由宿主负责。项目只保留 Node 通道作为运行实现。Chord 替换只发生在显式开启的测试打包中。

Cordis 4.0.0-rc.16 和 @deepseek-ai/cordis 4.2.1 都能在依赖就绪后激活。三个异步清理实际均为 `start3 start2 start1 end1 end2 end3`。它们不能直接保证 `start3 end3 start2 end2 start1 end1`，未作为运行依赖引入。

## 第三方扩展

清单校验把扩展点声明和贡献服务的契约文件解析为可比较的结构。daemon 只把拥有者自己的列表交给对应后台。context.ts 在激活前接收初始列表，ctx.extensions.watch 同步交付副本，后续变化由 process.ts 和 worker-entry.mjs 通过该实例的通道通知。取消或释放后不再回调。

页面提供方使用同一分发器的参数、资源转换、时限、取消和结果校验。宿主仅为当前窗口已登记的文档提供调用函数。这个分支不启动进程，也不将页面加入后台依赖图。独立契约和可选声明生成测试见 [independent-contract.test.ts](./__test__/independent-contract.test.ts)。

## 系统隔离实测

[isolation.test.ts](./__test__/isolation.test.ts) 用打包后的实际 worker 读取包外临时文件、访问 127.0.0.1 临时服务、检查测试专用环境变量并启动仅返回测试字符串的 Node 子进程。普通执行只检查探针运行和私有变量过滤，输出每项是否可访问。单独用下列命令验收，四项都无法访问才符合隔离要求。

```powershell
$env:VYKOR_REQUIRE_OS_ISOLATION = "1"
try {
  pnpm --dir packages/plugins exec vitest run --config ../../vitest.config.ts src/kernel/__test__/isolation.test.ts
} finally {
  Remove-Item Env:VYKOR_REQUIRE_OS_ISOLATION
}
```

当前 Windows 严格检查失败。普通独立进程允许读取包外文件、访问回环网络及启动子进程，只有测试私有环境变量未继承。不能据此开放不可信包。其他平台尚未验收。
