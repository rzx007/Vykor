# Agent Runtime 框架架构

> 状态：描述当前实现，并作为内部代码索引。
>
> 用代码直接调用 agent 时，见 [Vykor Agent SDK](./agent-sdk.md)。
>
> 一次运行怎样算成功/失败，见 [Agent Lifecycle Contract](./agent-lifecycle-contract.md)。
>
> 框架和 daemon 各管什么，见 [Agent Framework Capability Boundary](./agent-framework-capability-boundary.md)。
> daemon 如何托管 agent，见 [Daemon Application Architecture](./daemon-application-architecture.md)。
> 职责与入口的改造阶段见 [Agent Core 实施计划](./superpowers/plans/2026-12-05-agent-core-responsibility-convergence.md)。

## 一句话模型

一次用户提交创建一个 Run。一个 Run 可以有多个模型回合，每个回合生成一次模型回复并处理随后的工具调用。一次逻辑请求可能在传输失败后重试。工具结果写入活跃历史，再交给下一次请求。

```text
VykorAgent = 对话引擎执行接口 + 当前这一轮运行 + 子 agent 目录
DefaultNodeAgent.host = 插件 + 配置 + 记忆 + Node 资源
AgentEvent       = 「已经发生了什么」的事实记录
onEvent          = 框架要求上层「必须可靠地处理」这些事实
subscribe        = 旁观记录/渲染，不参与执行结果
requestPermission = 执行卡住，等外部点同意或拒绝
Run/ChildHandle  = 调用方用来控制「还在跑的那一轮」的把手
```

框架本身不依赖 HTTP、daemon、SQLite 会话表或 UI。最小用法：

```ts
import { createDefaultNodeAgent } from "@vykor/agent-runtime";

const agent = await createDefaultNodeAgent({ cwd: process.cwd() });
const unsubscribe = agent.subscribe((event) => console.log(event.type));
const run = agent.submitMessage("hi");
const result = await run.result;
unsubscribe();
await agent.close();
```

## 核心对象

| 对象 | 文件 | 职责（白话） |
|---|---|---|
| `VykorAgent` | `packages/agent-runtime/src/kernel/agent.ts` | 通用执行入口；管当前运行、互斥与显式租约释放 |
| `FrameworkAgentRun` | `packages/agent-runtime/src/kernel/framework-agent-run.ts` | 一轮执行：把内部事件整理成对外事件，支持中途插话、打断、等结束 |
| `AgentEventBus` | `packages/agent-runtime/src/kernel/event-source.ts` | 按顺序把事件交给「必须处理」的监听器；旁观者不互相拖累 |
| `AgentChildManager` | `packages/agent-runtime/src/kernel/children/child-agent.ts` | 管当前 agent **直接创建** 的子 agent：创建、运行、关闭 |
| `AgentChildRegistry` | `packages/agent-runtime/src/kernel/children/child-registry.ts` | 整棵子树共用的「按 ID 查 handle」目录 |
| child environment | `packages/agent-runtime/src/kernel/children/child-environment.ts` | 给子 agent 申请/释放工作目录（worktree） |
| `AgentSession` | `packages/core/src/session/agent-session.ts` | Core 直接调用的可选包装，为引擎指定会话 ID 并转发消息和历史操作 |
| `QueryEngine` | `packages/core/src/engine/query-engine.ts` | 真正跑「模型 ↔ 工具」循环，并维护历史 |
| AgentDefinition / TeamRegistry | `packages/coordinator/src/definitions/`、`src/teams/` | 唯一角色类型与纯解析；团队由 Node 根树创建实例 |
| WorkflowHost | `packages/agent-runtime/src/node/workflow/workflow-host.ts` | 持有活动 Workflow，负责取消、worker 收尾与保存终态 |
| 默认工具接线 / 本地 Jobs | `packages/agent-runtime/src/node/tools/`、`src/node/jobs/` | 创建宿主能力并注入工具；Jobs 复用 Host 的 Workflow 视图 |
| execution contracts | `packages/agent-contracts/src/execution/execution.ts` | 事件、回调、handle、内部执行上下文的类型约定 |

## 创建流程

```mermaid
flowchart TD
  Create["createDefaultNodeAgent(options)"]
  Shared["根树共享 · 事件总线、子目录、执行资源"]
  Session["会话 · ID、目录、设置"]
  Local["本机环境 · 工具、MCP、插件、记忆"]
  Engine["QueryEngine · 活跃历史、模型与工具循环"]
  Agent["NodeAgent · 执行接口和宿主操作"]

  Create --> Shared
  Create --> Session
  Session --> Local
  Session --> Engine
  Local --> Agent
  Engine --> Agent
  Shared --> Agent
```

需要 Vykor 默认 Node 能力的应用调用 `createDefaultNodeAgent()`。它在内部组装：模型提供方、QueryEngine、工具、hooks、权限策略、prompt、skills、插件、MCP、memory、沙箱、事件/回调边界，以及子 agent 生命周期。只需要执行内核的宿主改用 `createAgentKernel()`，并显式提供引擎、通用 prepare/release、工具绑定和 effects。
`createVykorRuntime()` 已不再从包的公开入口导出。

## 状态与能力归属

- QueryEngine 持有活跃消息和累计用量。Skill 说明、插件指引和记忆检索进入模型上下文，压缩按预算调整这份活跃历史。
- Kernel 持有当前 Run、插话队列、工具执行结算和子 Agent 控制。需要审批时由宿主应答，工具统一走参数验证、权限和派发检查。
- Node 持有本机工具、环境、插件及 MCP 连接。每次运行准备的是当前模型可用的工具，连接来源、目录和授权在实际执行时仍要核实。
- Daemon 消费可靠事件，把会话和运行结果写入持久记录。Agent 重新创建时，Daemon 加载历史，必要时核对未确认的工具结果。

## 从生产入口读源码

1. 默认 Node 从 `createDefaultNodeAgent()` 进入。公开工厂创建根 Agent 树共享的资源，然后为当前会话装配 Agent。 [默认工厂](../packages/agent-runtime/src/node/agent/default-agent.ts)
2. `composeVykorAgent()` 确定会话 ID 和工作目录，取得执行环境，接好查询引擎与本机能力。工厂提供的环境保持原对象。运行时接管前，组装阶段持有环境的失败回滚；接管后，由运行资源释放。 [会话组装](../packages/agent-runtime/src/node/agent/agent-composition.ts)
3. `KernelAgent.submitMessage()` 返回本次运行的句柄。`FrameworkAgentRun` 先准备工具、确认启动并绑定派发检查，再开始读引擎事件。 [Kernel 提交](../packages/agent-runtime/src/kernel/agent.ts) · [Run 执行](../packages/agent-runtime/src/kernel/framework-agent-run.ts)
4. `QueryEngine.submitMessage()` 准备请求、获取模型回复、处理工具调用。工具结果写回活跃历史，成为下一次模型请求的一部分。Shell 验收模块持有返工额度和成功工具证据，循环负责决定何时检查或继续。 [模型与工具循环](../packages/core/src/engine/query-engine.ts) · [Shell 验收](../packages/core/src/engine/tools/shell-completion-check.ts)
5. 对插件应用的访问由 Node 应用目录核对定义、捕获后端并管理可撤销的静态资源。插件激活和 MCP 连接状态由运行集成层提供；目录读取实际当前来源。 [应用后端目录](../packages/agent-runtime/src/node/plugin-apps/plugin-app-backend-catalogue.ts)

## 定义、团队和 Workflow 的接线

Node 从用户目录和插件读取角色文件，交给 coordinator 的纯解析函数，得到唯一 AgentDefinition。每轮捕获自己可用的角色目录；Workflow 不会为了查角色回退到进程全局插件注册表。

每棵根树创建一个 TeamRegistry，递归 child 借用该实例。两棵根树可以使用同名团队，成员和删除互不影响。默认工具 registry 和 createNodeJobBindings 位于 Node；tools 只接受具名接口，不再创建这些宿主。

Workflow 工具校验参数后调用 WorkflowToolPort.invoke。Node WorkflowHost 先保存初始快照，再启动 coordinator 调度和 child worker；后续 JobRead/JobWait/JobCancel 使用同一 Host 的 owner 视图。独立 SDK 默认使用文件仓库，daemon 应用提供一个共享 SQLite Host。Agent 关闭自己的视图，根树关闭私有 Host，借用的应用 Host 由应用关闭。正式入口是 `@vykor/agent-runtime/node/workflow`。

## 一次 submitMessage

```mermaid
sequenceDiagram
  participant Caller as 调用方
  participant Agent as KernelAgent
  participant Run as FrameworkAgentRun
  participant Host as 宿主准备
  participant Engine as QueryEngine
  participant Bus as AgentEventBus

  Caller->>Agent: submitMessage(内容, ids?)
  Agent-->>Caller: 同步返回 AgentRunHandle
  Run->>Bus: input.accepted
  Run->>Host: 准备本次工具范围和资源
  Host-->>Run: 已准备的能力与释放函数
  Run->>Bus: run.started
  Bus->>Host: 可靠事件保存后登记最终工具绑定
  Host-->>Bus: 登记完成
  Bus-->>Run: 启动事件已处理
  Run->>Run: 绑定最终工具派发检查和结果存储
  Run-->>Caller: started 回执完成
  Run->>Engine: submitMessage(内容, execution)
  loop 模型与工具回合
    Engine-->>Run: StreamEvent
    Run->>Bus: 输出、工具与用量事件
  end
  Run->>Run: 等待实际调用结束并释放运行资源
  Run-->>Caller: settled 确认执行停止
  Run->>Bus: run.completed / failed / interrupted
  Bus-->>Run: 可靠监听器已处理终态
  Run-->>Caller: result 完成
```

关键约定：

- `submitMessage()` **同步**返回一个还活着的 handle；真正执行在之后的 microtask 里启动。
- 同一个 agent **同时只能有一轮**根级运行。
- 模型流式事件（`StreamEvent`）只在框架内部流转；外面只看 `AgentEvent`。
- 结束类事件被「必须处理」的监听器消费完之后，`run.result` 才会完成。
- 启动回执等待可靠 `run.started` 投递、宿主登记、最终工具派发检查和结果存储绑定。宿主登记从实际 Run 取得仍在使用的 Node 工具对象。同名替代工具拥有自己的来源。这样子 Agent / HTTP 调用方拿到的是已经准备好执行的 Run。
- 监听器自己抛错，会让这一轮 run 失败；框架不会再通过**同一个已经失败的监听器**递归发结束事件。
- `runMessage()` 只是 `await submitMessage(...).result` 的快捷写法。

## 事件 / 回调 / Handle：怎么选？

| 你需要的是… | 用这个 |
|---|---|
| 上层必须可靠地处理「已经发生的事」（例如持久化、记账） | `onEvent` |
| 打日志、画界面等旁观，不影响执行结果 | `agent.subscribe()` |
| 执行必须等外部决定（同意/拒绝） | `requestPermission` |
| 主动控制还在跑的一轮（插话、打断） | `AgentRunHandle` / `AgentChildHandle` |

当前事件涵盖：输入受理、运行结束、文本增量、模型回合边界、工具、用量、领域事件、权限过程观察、子 agent 生命周期。
事件载荷可序列化，**不带** Promise、resolver、AbortSignal 或控制方法。

补充说明：

- `onEvent`：整条 agent 上只有一个；按顺序调用，且会 `await`。它失败 → 当前框架操作失败。
- `subscribe()`：可以挂多个旁观者；按事件顺序调用，但**不等待**它们的异步结果。某个旁观者抛错或拖慢，不会拖垮框架。
- 目前唯一需要「等返回值」的回调是 `requestPermission(request, scope)`。没配置时，框架默认拒绝。

`AgentRunHandle` 提供：

```text
started   // 这一轮何时真正开始
result    // 这一轮最终结果
steer(input)      // 中途插话（下一回合再吃进）
interrupt(reason?) // 打断
```

### 中途插话（steer）怎么排队

1. 调用 `steer()` 时，框架先同步检查，并把请求放进待处理队列；此时回执**还不算成功**。
2. QueryEngine 每到一个「还能继续跑模型」的回合边界，只取**一条** steer：先发 `input.accepted(delivery=steer)`，再把内容交给 QueryEngine，再单独把这条回执标成成功/失败。
3. 多条并发 steer 会按多个回合边界依次消费；后面那条投影失败，不会把已经交付成功的前面那条假装成失败。
4. 若模型/工具/事件投影先失败、run 被打断，或已经没有下一回合，队列里还没消费的回执一律以 `AgentRunNotAcceptingInputError` 拒绝。

最后一轮「不再调工具」的回合，以及达到最大回合数的边界，会先关掉插话通道，避免取走「再也触发不了下一模型回合」的输入。
框架只负责拒绝这些还没被消费的请求；要不要把「已持久化的输入」变成新一轮 run，是 daemon 的应用策略，不是框架的事。

## Tool 与权限

```text
QueryEngine
  -> 权限检查
  -> 发出 permission.requested 事件
  -> 调用 requestPermission（等外部决定）
  -> 发出 permission.resolved 事件
  -> 同意：执行工具
  -> 拒绝/超时：返回「被拒绝」的工具结果
```

工具通过 `ToolContext.agent` 拿到框架内部的执行上下文。
`Agent` / `Workflow` producer 用 `context.agent.children` 管子 agent；`JobSend` / `JobWait` / `JobCancel` 通过 `AgentJobHost` 路由到同一批 handle，领域遥测用 `context.agent.emit(domain.event)`。

## 子 Agent

`AgentChildManager` 完整拥有「直接创建的子 agent」的活体生命周期：

1. 生成规范的 `childId` 和 `sessionId`。
2. 在整棵树的目录里预检 `sessionId`；若活体已冲突，在申请工作目录之前就失败。
3. 通过 `AgentChildEnvironmentProvider` 申请 cwd / worktree。
4. 把 handle 登记到根树共享的 `AgentChildRegistry`，再发布 `child.created`。
5. 递归创建一个新的 `VykorAgent`，与父级共享：必须处理的事件出口、旁观者流、权限回调。
6. 启动子 run；子 run 使用普通的 input / run / output / tool 事件。
7. 活跃跟进：调用当前 run 的 `steer()`；排队跟进：串行启动下一轮。
8. 空闲超时（TTL）到期后：保存历史、关掉重资源、发布 suspended；之后再有输入，会恢复同一个子 agent。
9. `close` / 父级 abort：先进入 `closing` 并拒绝一切新输入 → 终止 run → 等任何进行中的 agent 创建结束 → 释放环境 → 只发布一次 `child.closed`。

子 run 返回的 `started` 回执里，`sessionId` / `inputId` / `runId` 必须与 manager 预先分配的完全一致。不一致时：框架打断该 run、关闭子 agent，并拒绝调用方——**不能**用本地 ID 覆盖框架回执。

若调用方自己提供 child 的 input ID：manager 在活体实例内缓存最近 256 个已完成请求，再加上全部未完成请求。
相同 ID + 相同内容 → 返回同一结果；相同 ID + 不同内容 → 拒绝。
这个窗口只保护框架活体 handle；daemon 的长期 HTTP 幂等由「持久化的 input/run 关系」负责，所以框架不会无限留历史。

子 agent 命令只接受规范的 `childId`。要用 `sessionId` 查找，走整棵树目录的 `getBySessionId()`。
`agent@team` **不是**命令别名，因此同类型 worker 并行时，不会静默互相覆盖，也不会在关闭后丢别名。

每个 `AgentChildManager` 只关闭自己直接拥有的子 agent；根与所有递归子 agent 共享同一个 `AgentChildRegistry`。
因此 `rootAgent.children.get(id)` / `getBySessionId(...)` 可以查到任意深度的后代，但真正释放资源仍由**创建它的那个 manager** 负责。
daemon 不会向框架回传 taskId、host、controls 或「投影用的不透明状态」。

## Agent 操作状态机

`VykorAgent.state` 是公开只读状态：

```text
idle --submitMessage--> running --run.result 完成--> idle
idle --compact/remember--> maintaining --完成--> idle
idle / running / maintaining --close--> closing --> closed
```

互斥由**同一套状态机**执行，而不是每个 API 各自 if 一下：

- `submitMessage` 同步抢占 `running`，所以同一个 tick 里连发两次也不会同时开跑。
- `loadHistory`、`clear`、`setModel`、`compact`、`remember` 只能从 `idle` 进入；冲突抛 `AgentOperationConflictError`。
- `compact` / `remember` 在整个异步过程中保持 `maintaining`，不能和 run、历史/模型修改穿插。
- `close()` 可重复调用：进入 `closing` 后拒绝新操作；先打断进行中的 run，等维护操作结束，取消并等待本 session 的后台 Workflow，再关子 agent、释放其余能力、排空必须处理的事件、释放运行时。各清理阶段都会跑完，最后再统一上报失败。

这层状态机是框架独立运行时的完整约束，不依赖 daemon。
daemon 在多客户端场景下还会额外加 session / cwd / 全局层面的准入策略。

## 维护 API

| API | 行为 |
|---|---|
| `getHistory` / `loadHistory` / `clear` | 管理当前内存里的对话历史 |
| `setModel` | 更新当前模型与 QueryEngine |
| `compact` | 压缩当前历史 |
| `remember` | 从历史里提炼 memory |
| `getUsage` | 累计 token 用量 |
| `inspect` | 模型 / 工具 / hooks / MCP / 沙箱快照 |
| `close` | 打断 run、等待后台 Workflow 收尾、关闭子 agent、排空事件、释放运行时 |

## 不变量（必须一直成立）

- `agent-runtime` 不 import server / daemon。
- 执行状态和活着的 handle 由框架拥有。
- 单个 agent 上：run、维护操作、历史/模型修改、close，服从同一套操作状态机。
- 应用只通过 `onEvent`、`subscribe`、`requestPermission` 和各类 handle 接入。
- 子 agent 递归继承同一套：模型客户端、必须处理的事件出口、旁观者流、权限回调。
- 子 agent 递归共享同一棵「按 ID 查 handle」的目录，但**不共享** manager 的所有权（谁创建谁关闭）。
- 默认 Node 组装生成会话 ID，并交给引擎和运行层。直接调用 Core 时，`AgentSession` 仍可在调用方省略 ID 时创建自己的 ID。
- 不存在对外的 daemon adapter、run host、或 child projection 公开 API。

## 模型尝试与资源所有权

QueryEngine 唯一持有消息历史；turn-context 冻结本轮请求，model-attempt-runner 执行单次模型请求，tool-execution-context 构造工具上下文。主生成、重试、收尾、压缩和有真实 Run 来源的记忆请求都先等待 ModelAttemptGate，结算完成后才发布 finished。准入或结算错误不当作网络错误重试。

NodeRuntimeResources 创建或借用 ExecutionRuntimeOwner、插件/MCP、Jobs、Workflow 与子环境。创建者负责关闭共享实例，child 只释放自己的视图；每轮 prepare 返回 release，准备失败、Run 终态和 close 都要释放，release 幂等。Kernel 不创建本机能力。


SDK 与 daemon 共用的执行核心支持 Jobs 3。ChildManager 按真实 run 占用许可，Framework 的实际停止与可靠保存分开；Workflow 默认只用 childId/runId，coordinator 独占 deadline 和重试。接口见 [Jobs 协议](./jobs-protocol.md)，实施与验收见 [共享核心计划](./superpowers/plans/2026-10-27-shared-execution-core.md)。
