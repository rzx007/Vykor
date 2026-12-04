# OpenHarness 跨会话交接实施计划

**第一版让助手代用户创建一个普通会话，并提交第一条任务消息。** 目标会话进入现有项目列表，复用普通运行、审批和历史。原会话只增加一个能查看状态和打开目标的交接卡。向已有会话追加消息、自动回传结果继续待定。 [一页需求](../specs/2026-12-02-cross-session-handoff-requirements.md)

## 任务 1　让助手调用普通会话创建和首发

现有 Desktop 路径从输入框进入 ordinary-prompt.ts，然后经普通 Run 接纳进入 session-run-executor.ts。「新对话」的首发先走 ordinary-session-creation.ts，再提交提示。交接复用相同的创建、接纳和派发逻辑，在后台把保存步骤放进同一事务，以满足失败时侧栏没有空会话。 [Desktop 输入入口](../../../apps/desktop/src/renderer/src/components/desktop/conversation-page/conversation-page.tsx) · [普通创建](../../../packages/server/src/http/routes/ordinary-session-creation.ts) · [普通输入](../../../packages/server/src/http/routes/ordinary-prompt.ts) · [现有保存和派发](../../../packages/server/src/application/session/execution/run-admission-service.ts)

- [ ] **工具入口。** 在 packages/server/src/application/session/execution/session-run-executor.ts 登记 SessionHandoff，沿用普通用户输入的接纳边界和宿主工具策略。仅允许实际 Desktop 用户请求的普通持久项目会话轮次发起，复用 ordinary-prompt.ts 的 Desktop 身份、项目范围、创建和发送权限。需要传递资格时，用当前 Run 的内部标记，旧输入重放和交接首轮无法取得发起资格。明确指令直接交接，指代不清先问。工具参数只有标题、首条指令和可选工作位置。来源与项目取宿主上下文。第一条消息用普通文本，带目标、约束、进展、下一步及可访问资料，沿用普通输入限制。
- [ ] **工作位置。** 默认使用所属项目的检出目录。用户要求隔离时，用 ordinary-workspace.ts 和现有 ordinary creation 预留记录新建工作副本。沿用 ordinary-session-creation.ts 的项目策略和运行配置解析。若为了共用需要提取函数，只提取两条路径都调用的准备步骤。任务需要只存在于原副本的未提交内容时，先请用户提供目标可访问的材料。
- [ ] **保存和派发。** 在 packages/server/src/application/session/ 新增 session-handoff.ts，工具和显式重试共用其中一个后台函数。复用 SessionOperationRunner、SessionStore.transaction、SessionRepository.create 和 RunAdmissionService.persistQueuedPrompt。项目、目录校验及可选 Git 准备在事务前完成。事务内保存普通会话、首条输入、首轮 Run 和来源工具记录的目标编号，提交后调用 dispatchPersistedRun。普通执行器负责首条用户消息投影。新会话保留来源会话 ID 和首条输入 ID，工作模式和工具限制沿用授权范围内的配置；审批请求由目标普通 Run 自己发起。 [会话仓库](../../../packages/services/src/sessions/session-repository.ts) · [工作目录准备](../../../packages/server/src/application/projects/ordinary-workspace.ts) · [普通运行入口](../../../packages/server/src/application/session/execution/run-admission-service.ts)
- [ ] **测试。** 在 packages/server/src/http/__test__/ 新增 session-handoff.integration.test.ts。使用 session-observation.integration.test.ts 已有的服务和脚本模型模式，客户端经普通输入发起。核对新会话同项目、无 parentId、首条输入完整、默认目录正确。显式隔离得到新的 Git 工作副本。注入第一次持久化失败时，数据库和侧栏均无目标会话；首轮开跑后只有一条普通用户消息。覆盖不具备创建权限的来源及旧输入重放。

## 任务 2　按原创建编号核对和重试

- [ ] **复用记录。** 宿主验证调用后，在已有来源工具消息的 metadata 保存目标会话 ID 和首条输入 ID，原工具入参已保存首条指令。可选工作副本也用这个目标 ID 预留。目标事务提交时补上首轮 runId。失败与结果未知沿用工具结果已有的 failureKind 和 executionState；首轮运行结果从普通 Run 读取。保留来源工具记录的身份校验和写入字段保护，普通工具回传不能写入宿主的交接回执。涉及 packages/services/src/conversations/conversation-repository.ts 的消息局部更新沿用其现有 upsert，packages/core/src/engine/tools/tool-result-feedback.ts 将回执键标为宿主字段。 [原有工具消息投影](../../../packages/server/src/application/session/transcript/transcript-projection.ts) · [工具反馈字段](../../../packages/core/src/engine/tools/tool-result-feedback.ts)
- [ ] **按钮接线。** 在 ordinary-session-operations.ts 增加一个普通会话写操作，接收来源工具消息定位和当前 libraryID。沿用 session-access.ts、ordinary-access.ts、SessionReadResource.writeOperation、sidebar-query.ts 和 ordinarySessionWrite 的写权限与连接校验。宿主核对当前项目仍可创建、来源与原工具调用对应，读取原指令和原编号后调用任务 1 的函数。已提交则返回原目标编号并刷新原卡片，由用户点击打开；确知未提交时才继续原创建，已准备的工作副本按原编号核对复用。首轮已开始、结束或重启中断时，只恢复原回执。此操作提交原请求，读取状态走普通会话快照。 [普通会话写操作](../../../packages/server/src/http/routes/ordinary-session-operations.ts) · [客户端写操作](../../../packages/client/src/resources/session/session-read-resource.ts)
- [ ] **测试。** 扩展同一个 HTTP 集成测试。分别模拟提交前失败、已提交后回执丢失、重复点击、跨会话库提交和目标已删除。确认重试最多得到一条目标、一条首条输入、一个首轮，删掉目标后原卡片显示会话已不存在。测试夹具控制失败点，重试走正常写入口。

## 任务 3　在原会话显示普通运行状态

- [ ] **轻量卡片。** 在 Desktop conversation-page 的 transcript.tsx 和 message/blocks/assistant-message.tsx 接一张卡片，复用现有卡片和 openSession。卡片挂载且首轮未结束时，按目标 ID 用 sidebar-query.ts 已有 observe 读取普通会话快照和事件。只取回执对应的 Run 与该轮公开待批记录。切换会话库或卸载时取消读取，刷新依靠同一套快照和事件。目标首条消息旁的来源入口按现有会话访问规则导航。 [现有会话观察入口](../../../apps/desktop/src/renderer/src/stores/desktop-session/sidebar-query.ts) · [现有开工事件投影](../../../packages/server/src/application/agent/daemon-agent-event-projector.ts)
- [ ] **显示规则。** 来源工具已知没提交时显示「提交失败」，无从确认时显示「待核对」。目标首轮 pending 显示「已排队」，收到持久状态 running 才显示「处理中」。同一轮有待用户批准的请求时显示「等待批准」，用户打开目标使用现有批准界面。后续轮次的状态不改写首轮结果。
- [ ] **实际入口验收。** 用临时项目和脚本模型，从 Desktop 输入框发起正常交接；分别指定默认目录、独立工作副本，验证留在原会话、首轮开工和双向入口。对保存失败和丢回执分别从卡片重试，确认只开一次。让目标运行一个需要批准的测试工具，确认原卡片提示等待、动作在目标批准前未执行、批准后只执行一次。组件测试放在 message/blocks/__test__/session-handoff-card.test.tsx。

~~~powershell
pnpm --filter @vykor/server exec vitest run src/http/__test__/session-handoff.integration.test.ts src/http/__test__/ordinary-session-creation.test.ts
pnpm --filter @vykor/desktop exec vitest run src/renderer/src/components/desktop/conversation-page/message/blocks/__test__/session-handoff-card.test.tsx
pnpm check:retired-ui
pnpm check-docs
~~~
