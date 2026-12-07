# Agent Core 职责与入口收敛实施计划

> 状态：两轮收敛已实施并验收。实际检查结果见文末记录。

## 目标与范围

阅读真实生产源码应能从公开工厂追到 Agent Loop，理解模型请求、工具执行、活跃历史、运行状态和会话恢复。保留现有 Core、Runtime 和 Daemon 包边界，逐步收敛入口与职责。当前行为见[框架架构](../../agent-runtime-framework-architecture.md)，调用方法见[Agent SDK](../../agent-sdk.md)。

```mermaid
flowchart TD
  APP["默认 Node SDK / Daemon"] --> NODE["Node Agent · 组装与核实运行能力"]
  EMBED["自定义宿主 · /kernel"] --> RUN["Kernel · 创建 Run、事件、取消和收尾"]
  NODE --> RUN
  RUN --> MODEL["QueryEngine · 模型请求"]
  MODEL -->|"工具调用"| TOOL["受检查的工具执行"]
  TOOL -->|"结果写回活跃历史"| MODEL
  MODEL -->|"最终回复或停止"| RUN
  RUN -->|"可靠事件"| HOST["宿主 · Daemon 保存会话"]
```

- **引擎持有活跃消息。** 技能和记忆为模型请求补充内容，压缩按预算替换请求使用的历史。工具结果写回历史，循环决定继续或结束。
- **Kernel 持有本次运行。** 负责互斥、接纳插话、跟踪真实工具调用、发布终态。准备后的最终工具范围用于派发检查和结果存储绑定。
- **Node 持有本机资源。** 根 Agent 建立执行资源和共享目录，子 Agent 借用。会话装配环境、工具、MCP 和插件，每次运行按当前来源和授权准备工具。
- **Daemon 持有持久记录。** 处理可靠事件并保存消息、运行和结果。重开时恢复历史，按记录核验中断和未确认副作用。

Pi 的启发是按用途提供运行入口，并把扩展放在它起作用的时点。Vykor 的授权、持久化及故障处理以本项目[生命周期契约](../../agent-lifecycle-contract.md)为准。 [Pi Loop 源码](https://github.com/earendil-works/pi/blob/main/packages/agent/src/agent-loop.ts#L159) · [Pi SDK](https://docs.pi.dev/latest/sdk)

## 阶段一　对齐真实调用路径

- [x] 校准[框架架构](../../agent-runtime-framework-architecture.md)的创建与提交图。画出能力准备、可靠启动、最终工具绑定、引擎事件、执行结算和终态保存。
- [x] 在 [Agent 组装](../../../packages/agent-runtime/src/node/agent/agent-composition.ts)返回已解析的 `sessionId`，由 [Node Agent](../../../packages/agent-runtime/src/node/agent/agent.ts)传给 Kernel。引擎构造已使用同一个 ID。Core 的公开 `AgentSession` 保留。
- [x] [Kernel 提交](../../../packages/agent-runtime/src/kernel/agent.ts)直接把 `sessionId` 和现有引擎传给 [Run](../../../packages/agent-runtime/src/kernel/framework-agent-run.ts)。Run 直接向引擎提交消息并读取用量，结果中的历史仍由 Agent 的读取入口提供。先确认 SDK 和子 Agent 用例覆盖相同会话 ID 及本轮工具上下文。
- [x] 从公开工厂沿真实调用追到引擎。现行架构文档逐处链接默认组装、Kernel 提交与 `QueryEngine`；验收看每处持有什么状态、以什么接口交给下一层。

验收核对句柄、事件和工具上下文中的会话 ID。审批拒绝须阻止派发，取消和清理须确认真实调用结束。

```sh
pnpm --filter @vykor/agent-runtime exec vitest run src/kernel/__test__ src/node/agent/__test__/sdk.test.ts src/node/runtime/__test__/framework-agent-run-input.test.ts src/node/runtime/__test__/framework-agent-run-settlement.test.ts
pnpm test:agent-integration
```

## 阶段二　按调用者整理导出

- [x] 默认 SDK 根入口先列工厂和直接使用的契约。兼容导出显式归组后保留；现有核对范围包括错误类、工具补读身份和插件宿主辅助。
- [x] 核对 Runtime 根入口、`/kernel`、`/node/workflow` 及 Core 根入口、`/engine`、`/context-budget` 的实际调用和打包声明。把仓内上下文诊断调用迁往已有 `/context-budget`，Workflow 统一指向已有子入口。
- [x] Core `/engine` 明示面向循环的主要导出，将其余继承项准确标注为兼容。已发布符号的移除属于单独的版本决策。
- [x] 运行 Core 与 Runtime 类型检查、包边界检查和 Runtime 打包消费测试。包外使用默认工厂、Kernel 和 Workflow 三个实际入口，复核错误类身份与补读工具身份在各自使用的 bundle 中一致。

源码入口见 [Core 根入口](../../../packages/core/src/index.ts)、[Core /engine](../../../packages/core/src/engine/index.ts)、[Runtime 根入口](../../../packages/agent-runtime/src/index.ts)和[打包检查](../../../packages/agent-runtime/scripts/verify-pack.mjs)。

## 阶段三　让组装代码表达资源归属

- [x] 在 [Node 运行资源工厂](../../../packages/agent-runtime/src/node/runtime/default-runtime.ts)直接构造 `NodeRuntimeResources`，用必填构造参数传入设置、客户端、工具表、权限、钩子、引擎和本轮能力目录。移除内部 Builder 层，保留构造、登记和关闭顺序。
- [x] 将 Remember 工具注册和记忆检索注入下放到 [Node 记忆](../../../packages/agent-runtime/src/node/memory/README.md)，在 [Node 集成](../../../packages/agent-runtime/src/node/runtime/runtime-integrations.ts)原有的接入位置调用。记忆关闭时取消检索，工具来源保持一致。
- [x] 验证独立 Agent 初始化失败只释放自有资源、子 Agent 关闭不释放借用资源、远端工具连接换代后旧能力无法被后续 Run 使用，以及记忆关闭不出现在工具和模型上下文中。

验收用例入口见 [Node 组装资源](../../../packages/agent-runtime/src/node/runtime/README.md)与[Node Agent](../../../packages/agent-runtime/src/node/agent/README.md)。

```sh
pnpm --filter @vykor/agent-runtime exec vitest run src/node/agent/__test__/sdk.test.ts src/node/memory/__test__ src/node/runtime/__test__/runtime-integrations.test.ts src/node/runtime/__test__/execution-ownership.test.ts src/node/runtime/__test__/default-runtime.test.ts
```

## 阶段四　收窄循环里的具体策略

- [x] 追踪原生图片生成的资格条件和派发证据。在明确的请求准备边界计算资格，并和普通工具准备共用实际授权范围。QueryEngine 继续处理请求结果、已触发副作用和重试决策。单独验证工具被隐藏、工具来源替换、子任务范围、输出限制与流中断。
- [x] 核对 Shell 完成检查的职责。现有工具完成检查模块已负责构造调用和解释退出结果。Run 中的模型返工和完成条件沿用现有路径，并通过 Daemon 入口验证。
- [x] 用 Core 集成用例重跑多回合执行、拒绝、取消、网络重试与压缩。用 Node 与 Daemon 的真实入口核对关键监听保存顺序、最终工具授权和未知结果的恢复。

源码入口见 [QueryEngine](../../../packages/core/src/engine/query-engine.ts)、[图片请求准备](../../../packages/core/src/engine/model/native-image-generation.ts)和[工具流程](../../../packages/core/src/engine/tools/README.md)。

```sh
pnpm --filter @vykor/core test
pnpm --filter @vykor/api exec vitest run src/providers/__test__/codex.test.ts
pnpm --filter @vykor/server exec vitest run src/application/session/execution/__test__/completion-check.integration.test.ts src/application/agent/__test__/daemon-agent-event-projector.test.ts
```

## 第二轮　沿运行路径核对扩展的职责

1. **装配与资源交接。** 组装层取得实际执行环境并负责初始化失败回滚。把宿主工厂返回的环境按原对象交给运行资源，才能保留审批模式变化时的环境方法。构造完成后由运行资源关闭环境。 [会话装配](../../../packages/agent-runtime/src/node/agent/agent-composition.ts)
2. **准备与启动。** Node 准备本轮工具及释放动作。Kernel 固定最终工具绑定。可靠启动事件保存后，运行直接调用本次准备返回的登记回调，宿主只收到实际保留的 Node 工具对象。之后才确认启动并发起模型请求。 [运行入口](../../../packages/agent-runtime/src/kernel/framework-agent-run.ts) · [本次能力准备](../../../packages/agent-runtime/src/node/agent/agent.ts)
3. **循环与验收。** 引擎发起模型请求、执行受检工具、更新历史并处理插话。Shell 验收模块保存返工额度和成功工具证据。记忆为模型提供检索结果，压缩计算下一份活跃历史，引擎应用结果。 [模型循环](../../../packages/core/src/engine/query-engine.ts) · [验收策略](../../../packages/core/src/engine/tools/shell-completion-check.ts)
4. **扩展与应用资源。** 插件运行集成层管理激活和替换。MCP 连接记录当前来源及代际。应用目录核实本次应用的安装身份，捕获相应后端，并撤销失效静态资源。会话持久化由 Daemon 处理可靠事件。 [运行集成](../../../packages/agent-runtime/src/node/runtime/runtime-integrations.ts) · [应用目录](../../../packages/agent-runtime/src/node/plugin-apps/plugin-app-backend-catalogue.ts)

两处行为回归走默认 Node 工厂。一处检查完全访问回到询问模式后，来自宿主的执行环境方法仍能恢复网络限制。一处检查工具收窄后，同名的宿主工具贡献不会让原工具被登记为活跃绑定。

## 第三轮　核对 Run 收尾、重试与恢复的状态归属

1. **模型历史由 Core 持有。** 自动压缩更新模型当前可见的消息。每次按当前模型的规格设定预算；可靠压缩事件保存失败时停止本轮，以免用一份未确认的新历史继续。 [压缩与重试](../../compact-service-design.md)
2. **记忆由 Node 和相应的存储维护。** Node 在 Run 结算时保存本轮确认的工具结果，关闭 Agent 时取消正在进行的记忆抽取。会话重开后的手动抽取从保留下来的输入定位所属 Run，读取该轮已确认的工具结果。Daemon 在成功 Run 后用已保存的转录生成会话检查点，压缩读取时核对来源消息仍在转录里。 [记忆与检查点](../../context-memory-map.md)
3. **会话转录与 Run 终态由 Daemon 持久化。** 手动压缩与回退以转录事务为准。随后同步或丢弃热 Agent，下一次按已提交记录恢复。子 Run 的在线结算和重启补写共用同一套结果校验。 [会话维护](../../../packages/server/src/application/session/maintenance/README.md) · [事件投影与恢复](../../../packages/server/src/application/agent/README.md)

## 第四轮　核对扩展的注册、Run 范围和失效时点

1. **Node 装配并登记扩展。** 运行接入层发现插件、启动 Native Tool 和 MCP 后端。初次连接及认证重连沿同一入口发布工具和应用资源。工具名冲突解除后可以重新发布，已启动的 Native Tool 后端继续使用。 [运行接入](../../../packages/agent-runtime/src/node/runtime/runtime-integrations.ts)
2. **Run 固定实际执行范围。** Daemon 先确定插件范围，Node 捕获工具、技能及 MCP 连接，Kernel 对本轮工具应用最终限制。结构化 Skill 输入和插话使用目标 Run 的技能目录，MCP 工具和资源操作使用同一个已捕获连接。 [技能调用](../../skill-prompt-flow.md) · [工具准备](../../../packages/agent-runtime/src/node/tools/README.md)
3. **宿主决定旧能力何时失效。** 认证操作用本轮绑定核对同名服务器的当前配置。市场替换在获得维护窗口后撤销目标应用凭证并确认旧后端停止，旧 MCP 连接未确认退出时，同名重试不会启动新后端。传统卸载在取得维护窗口后撤销旧凭证，因忙被拒时原凭证仍可使用。 [MCP 连接](../../../packages/mcp/src/connections/README.md) · [会话插件维护](../../../packages/server/src/application/session/plugins/README.md)

## 每阶段验收

可读性用真实生产路径核对。公开入口要能直接找到创建、提交和关闭方法。默认工厂应能解释根树资源和会话资源的归属。循环代码应能顺着读出准备请求、模型请求与重试、回复入历史和工具执行。跨层传递的状态从能够核实它的一侧取得。

先运行阶段内受影响的类型检查与用例，再运行 `pnpm check-docs`、`pnpm check:retired-ui` 和 `git diff --check`。涉及公开入口的阶段另运行 `pnpm --filter @vykor/agent-runtime test:pack`。涉及派发或恢复时使用生产入口，夹具只准备状态和模拟外部服务。每阶段独立记录命令、范围、结果和未核实事项。

## 验收记录

- 2026-12-05 阶段一已落地。Kernel、Node SDK、组装、插件选择和 Run 事件回归通过。桌面流式写入和 Server 客户端模型重试共 9 项通过。完整 Agent 跨包集成 205 项通过，1 项按现有配置跳过。
- 2026-12-05 阶段二逐项核对六个入口的导出名、类型或值标记、声明来源，结果一致。Core 639 项与 Server 上下文入口 55 项回归通过。首次打包完成声明、错误类身份、原生工具和补读身份核验，Windows 终端场景随后被旧版 Job 参数阻断。验收脚本改用 `target` 和 `targets` 后，已打包消费者的终端和子 Agent 用例复跑通过。重新执行 `pnpm --filter @vykor/agent-runtime test:pack` 整体通过，包含三个包入口、声明、身份检查和实际终端与子 Agent。

- 2026-12-05 阶段三完成并通过 120 项组装、记忆、MCP 与所有权回归。默认 SDK 的首轮模型请求验证了检索结果。
- 2026-12-05 阶段四完成并通过 Core 640 项、Codex 41 项、Kernel 与 Run 88 项、Daemon 验收及事件投影 51 项。Runtime 整包与包边界检查通过。
- 2026-12-05 补充生产源码可读性验收。默认工厂直接建立根树资源，QueryEngine 把模型重试与回合提交放在各自的控制块，SDK 和架构说明指向生产入口。复跑 Core 640 项、Node 组装与 SDK 65 项、Daemon Shell 验收 9 项和 Kernel 子任务结果 9 项，通过两包类型检查。
- 2026-12-05 第二轮通过 Core 640 项、Runtime 940 项（9 项按现有配置跳过）、真实子任务结算与共享 Job 39 项、Daemon 验收和事件投影 51 项。市场实际安装、更新、卸载及 MCP 订阅连续性通过。三类发布入口的独立消费者、Core、契约、Runtime、Server 类型检查、架构边界、文档及退役 UI 检查均通过。
- 2026-12-05 第三轮通过 Core 648 项、Runtime 942 项（9 项按现有配置跳过）、Daemon 138 项、服务层记忆和存储 78 项、跨包压缩和重试 14 项、HTTP 恢复和重试 12 项。新增回归覆盖 worktree 检查点、回退后重开、子 Run 终态恢复、压缩事件保存失败、记忆抽取取消及已保存后的清理失败。Runtime 打包与架构边界检查通过。
- 2026-12-06 第四轮通过 Runtime 定向回归 183 项、Server 定向回归 376 项、MCP 176 项、Skills 60 项、Core 工具发现 22 项、HTTP 集成 11 项。新增回归覆盖 Skill 排队和插话、MCP 重连和注册重试、卸载被拒时保留原凭证、重载中断目标应用后撤销旧凭证。MCP、Runtime 和 Server 类型检查及 Runtime 打包通过。
