# Context And Memory Map

> 状态：当前 Context、Prompt 与长期记忆的总索引。

这份文档把 Vykor 里会影响 agent 上下文、长期记忆或运行行为的几条线放在一张图里。重点回答三个问题：

- 什么时候写入
- 从哪里注入到模型上下文
- 它实际解决什么问题

## 总览

| 来源 | 存放位置 | 什么时候写入 | 哪里注入/读取 | 作用 |
| --- | --- | --- | --- | --- |
| 全局 `AGENTS.md` | `$VYKOR_CONFIG_DIR/AGENTS.md`，默认 `~/.vykor/AGENTS.md` | 「设置 → 全局指令」或 `/profile init` | context 层。文件缺失时读取同目录旧 `SOUL.md` | 设置跨项目的身份、语气、详略和协作默认值 |
| 个人记忆 | `$VYKOR_CONFIG_DIR/USER.md`，默认 `~/.vykor/USER.md` | 「设置 → 记忆」、聊天显式要求或批准候选更新 | volatile 层，每次构建请求时读取 | 记录常用 Shell、语言等跨项目偏好 |
| `user_profile_pending/*.json` | `$VYKOR_CONFIG_DIR/user_profile_pending/` | `queueUserProfileUpdate()` 生成候选更新 | 不直接注入；`approvePendingUserProfileUpdate()` 后才合并进 `USER.md` | 防止自动抽取直接改用户档案，保留人工审批边界 |
| local rules | `$VYKOR_CONFIG_DIR/local_rules/projects/<project>-<hash>/facts.json` 和 `rules.md` | daemon root Run 成功收尾后从用户消息正则抽取；`/remember` 也会触发；`/facts replace` 可显式替换 | `buildPromptLayers()` 按 cwd 从本项目 `facts.json` 中有来源且未被取代的条目生成 volatile local environment rules | 记录本项目环境事实，例如 SSH 主机、IP、路径、conda 环境、API endpoint |
| Project Instructions | 当前 cwd 向上查找 `AGENTS.md`、`CLAUDE.md`、`.claude/CLAUDE.md`、`.claude/rules/*.md` | 用户或项目维护者手动写入 | `loadClaudeMdPrompt()` 组装成 `# Project Instructions`，进入 context 层 | 当前项目的构建、测试、协作和代码规范 |
| 旧工作台自定义指令 | `$VYKOR_CONFIG_DIR/settings.json` 的 `systemPrompt` | 保留原有数据 | 「设置 → 全局指令」提供只读预览 | 用户自行选择要合入全局指令的内容 |
| Environment facts | 运行时动态生成，不单独落盘 | 每次构建 system prompt 时计算 | `formatEnvironmentSection()` 进入 stable 层 | 告诉模型当前 OS、cwd、home、git branch、真实 shell launcher 和命令规则 |
| Permission/Fast/Reasoning | settings 或 session runtime metadata | `/plan`、权限模式切换、settings 更新、创建 session 时写入 metadata | `buildPromptLayers()` stable 层 | 让模型知道当前权限模式、是否 fast mode、reasoning effort/passes |
| Available Skills | skills/plugin discovery 结果 | 启动或刷新 runtime 时发现 | `buildPromptLayers()` stable 层 | 告诉模型当前可用 skill 及其描述 |
| Project Memory | `$VYKOR_CONFIG_DIR/data/memory/<project>-<hash>/` | `/memory add`、`/remember`、自动 memory extraction 写入 | 运行时由 `QueryEngine` 按当前用户输入检索，作为临时 `system-reminder` 注入；`/context` preview 也会展示 `# Project Memory` | 记录项目级长期语义事实，例如决策、约定、偏好、不可从代码推导的信息 |
| Session Memory checkpoint | `$VYKOR_CONFIG_DIR/data/session-memory/<project>-<hash>/<sessionId>.md` | root Run 成功收尾后，`SessionPostRunMaintenance` 从 durable transcript 调用 `updateSessionMemoryFile()` | compact/autocompact 时通过 `sessionMemoryToCompactText()` 注入摘要 prompt | 保留显式 Goal（若有）和近期工作 |
| Session runtime history | `$VYKOR_CONFIG_DIR/data/session-runtime/sessions.db` | daemon session 收到输入、消息、part、run、permission、task 事件时写入 | `/sessions`、`/resume`、daemon restart recovery 读取；不是普通 system prompt 记忆 | 会话恢复和重放历史，不等同长期记忆 |
| Output styles | `dataRoot/output_styles/*.md`，默认 `~/.vykor/output_styles/*.md` | 用户手动添加 | 输出样式服务读取，不作为事实记忆注入 | 改变回答呈现风格 |
| Credentials | `$VYKOR_CONFIG_DIR/credentials.json` | `/auth login`、provider API key 保存 | provider/auth resolution 读取；不得注入 prompt | 保存供应商凭据 |

上表的 `$VYKOR_CONFIG_DIR` 表示统一选定的 `dataRoot`，不是要求必须设置环境变量。显式启动参数、环境变量、home 定位记录和默认 `~/.vykor` 按顺序选根；`data/*` 都由它派生。项目真实目录与共享技能保持原位置，迁移只改受管结构化路径和项目目录对应的规则/记忆键，ID、来源与正文保持。操作见[用户数据根与迁移恢复](./data-root-migration.md)。

临时会话的消息、普通 Run、权限、目标和事件仍只在内存，不进入 SQLite、业务草稿或迁移记录。附件、工作流及用户显式记住的内容继续按原生命周期持久化；自动记忆抽取仍跳过临时聊天。

## Prompt 注入顺序

常规运行时的 system prompt 由 `packages/prompts/src/index.ts` 里的 `buildPromptLayers()` 组装，当前顺序是：

```text
stable
  default identity
  invariant guidance
  Environment
  Permission Mode
  Session Mode / Reasoning Settings
  Available Skills
  Delegation Guidance

context
  Global Instructions
  Project Instructions

volatile
  USER.md
  Local Environment Rules
  Project Memory（仅调用方传入 memoryContent 时）
```

运行时还有一条额外的 per-turn 注入线：Project Memory 会按当前用户输入检索相关内容，以临时 `system-reminder` 拼到本轮 system prompt 上。这个 reminder 不会写回消息历史，也不会修改常驻 system prompt。

## 各条线的职责边界

### 全局 `AGENTS.md`

全局指令决定助手在项目之间延续的默认习惯。

- 默认语气
- 回答风格
- 长期协作姿态
- 不涉及具体项目的行为偏好

不适合写：

- 项目构建命令
- provider/API key
- 临时任务状态
- 当前 repo 的具体约束

入口：

- 读取与保存由 `readGlobalInstructions()`、`saveGlobalInstructions()` 处理，运行时通过 `loadGlobalInstructions()` 加载。
- 诊断：`inspectPersonalPromptFiles()`
- 初始化：`initializePersonalPromptFiles()`

缺少全局 `AGENTS.md` 时，模型可读取旧 `SOUL.md`。设置中可预览原文并保存到全局 `AGENTS.md`。空文件也算已配置，清空后不会再读取旧人格。两个文件都存在时，旧内容供用户手动合入。历史设置和会话中遗留的 `replyStyle` 会在读取时忽略。

权限与安全规则始终生效。在适用范围内，当前用户明确要求优先于项目的工作流偏好，项目规则优先于全局默认。项目内子目录规则只在自己的范围内优先。显式提供的完整会话提示词继续沿用宿主的覆盖约定。

### 个人记忆（`USER.md`）

`USER.md` 只回答“这个用户长期偏好什么”。适合写：

- 用户偏好中文或英文
- 偏好简短总结还是详细解释
- 是否希望先给风险点
- 常用工作流习惯

「设置 → 记忆」显示个人记忆全文，可修改、清空后保存。保存会核对读取版本。并发修改时保留草稿，重新读取后可对照当前内容。切换后台连接时重新加载目标文件。

受信会话用 `EditPersonalMemory` 新增、更正或删除个人记忆，独立于项目记忆开关。更正和删除只在恰好一处完整行匹配时提交，重叠的匹配也算多处。宿主在写入前复查连接、会话、本轮输入和工具权限。追加指令后需新发一轮，第三方应用、后台任务和恢复的 Run 不继承这项授权。原有的 `Remember` 仍支持项目记忆和兼容的个人记忆追加。

设置和聊天共用文件锁，在同目录写临时文件后核对磁盘原文再原子替换。文件读取和受管写入共用内容检查，明显凭据值会被拦截，诊断不回显原值。编辑器可读全文，模型每次请求最多读取全局指令 12,000 字符和个人记忆 8,000 字符。个人记忆的保存、新增和更正都校验写入后的长度，超长旧文件仍可查看和删除条目。既有的候选更新仍需批准后才能合并。

入口：

- 读取：`loadUserProfile()`
- 候选更新：`queueUserProfileUpdate()`
- 审批合并：`approvePendingUserProfileUpdate()`

### local rules

local rules 保存项目环境事实，不是用户偏好。自动写入用正则从用户消息抽取机器信息；用户也可以明确选择旧键进行手动替换。例如：

- `ssh user@host`
- IP 地址
- `/data/...`、`/mnt/...` 等数据路径
- `conda activate xxx`
- API endpoint
- 环境变量名
- git remote

写入结果有两个文件：

```text
local_rules/
  projects/<project>-<hash>/
    facts.json
    rules.md
```

`facts.json` 是结构化事实，`rules.md` 是供人查看的自动生成缓存。自动抽取记录要求有会话、消息和消息时间；手动替换记录保存操作 ID 和时间，不伪造消息 ID。提示词只读取未被取代、未命中凭据检查的有效记录，并显示记录日期和使用前核验提示。日期不代表工具核验时间，也不会触发自动过期。缺来源或损坏的文件不会作为空事实覆盖旧文件，`/context status` 会显示不可读。

`/facts list` 可查看当前项目的准确键、状态和来源；`/facts replace <旧键> => <新值>` 只替换明确选中的键。新键已存在且有效时保留其原来源，不新增重复记录；目标键已失效则拒绝。旧键作为已取代记录留下，历史重扫不会恢复它；如果旧地址也在另一条有效记录中，结果只提示那个键，不连带修改。`/context status` 的 sourced 数量只计实际可注入的记录。

入口：

- 抽取：`extractFactsFromText()`
- 会话更新：`updateRulesFromSession()`
- 显式替换：`replaceFact()`（由 daemon 的 `/facts` 接口调用）
- prompt 读取：`loadLocalRules()`

当前接线：`SessionPostRunMaintenance` 在 root Run 已经 durable completed 后更新 local rules；`SessionMaintenanceService.remember()` 成功后也会更新。失败只记录告警，不改变 Run 或 `/remember` 的结果。

### Project Instructions

Project Instructions 是项目规则，优先级应高于用户长期偏好。它从 cwd 往上找：

```text
CLAUDE.md
.claude/CLAUDE.md
.claude/rules/*.md
```

适合写：

- 本项目测试命令
- lint/build 规则
- 代码风格
- 安全边界
- 目录约定

入口：

- 发现：`discoverClaudeMdFiles()`
- 组装：`loadClaudeMdPrompt()`

注意：当前 Vykor prompt builder 读的是这些 Claude 风格项目文件。仓库根目录里的 `AGENTS.md` 是当前 Codex 协作环境的外部指令，不属于 Vykor 自己的 prompt builder 读取链路。

### Project Memory

Project Memory 是项目级长期语义记忆，适合保存无法稳定从代码或 git 推导出来的内容，例如：

- “我们决定废弃某个命令，因为会误导用户”
- “这个项目 prefer 某个 provider”
- “某个方案已验证不可行”

它和 local rules 的区别：

| 项 | local rules | Project Memory |
| --- | --- | --- |
| 抽取方式 | 正则 | LLM 或手动 `/memory add` |
| 内容类型 | 机器环境事实 | 语义事实、决策、约定 |
| 作用域 | 项目级 `<project>-<hash>` | 项目级 `<project>-<hash>` |
| 注入方式 | 从有来源的 `facts.json` 条目生成 prompt 文本 | 按当前输入检索后临时注入 |

入口：

- 目录：`getProjectMemoryDir(cwd)`
- 管理：`MemoryManager`
- 运行时检索：`createAgentMemoryRuntime()` + `QueryEngine.setMemoryRetriever()`
- 来源查看：`/memory show` 或记忆 API 的 `source` 字段（来源类型、会话 ID、消息指纹）
- 手动命令：`/memory`、`/remember`
- 自动抽取：Daemon 的 `SessionPostRunMaintenance` 在根 Run 的成功终态落盘后调用 Node 记忆服务。

Node 用已结算 Run 的工具活动判断本轮是否已经写过长期记忆。会话重开后的 `/remember` 以当前转录中最近的用户输入定位所属 Run，读取该轮已确认的工具结果。失败或中断的 Run 提供空的工具结果。旧转录缺少 Run 关联时，沿用从历史消息判断的逻辑。

### Session Memory checkpoint

Session Memory checkpoint 是从已保存会话文本生成的压缩辅助文件。长期项目记忆单独保存可跨会话检索的事实。

写入内容：

- 绑定到本轮运行的显式 Goal（若有）
- 最近消息摘要，超出预算时优先保留最新消息

构建函数支持调用方提供 `next_step`、`verified_state` 和 `active_artifacts`；当前 daemon 收尾链路未提供这些字段。

写入时机：

- root Run 成功写入 durable 终态后，`SessionPostRunMaintenance` 调用 `updateSessionMemoryFile()`

读取时机：

- `/compact`、主动压缩或模型报超长后的压缩共用读取入口。worktree 使用所属项目的设置根。临时会话、关闭检查点或无法读取项目设置时跳过检查点。
- 文件记录来源消息 ID。来源必须还在同一会话的持久转录中，回退或手动替换历史后才能排除旧快照。早期无来源标记的文件等下一次成功 Run 更新后才可再次使用。

所以它不是常规 system prompt 的一部分，也不是 `/resume` 的完整会话历史。

### Session runtime history

Session runtime history 存 daemon 会话的完整运行状态，包括 sessions、inputs、messages、parts、runs、tasks、permissions 等。

它解决的问题是：

- `/sessions` 列表
- `/resume` 恢复
- daemon 重启后 recovery
- 中断 run 的可追踪状态

它不应该被当成长期记忆，也不会每次构建 system prompt 时全量注入。

## 哪些是自动写入

| 来源 | 自动写入时机 | 是否需要 LLM | 是否 best-effort |
| --- | --- | --- | --- |
| Session Memory checkpoint | root Run 成功收尾后 | 否 | 是 |
| local rules | root Run 成功收尾；`/remember` 成功后也扫描 | 否 | 是 |
| Project Memory auto extract | 每轮成功结束后，受 `memory.autoExtractEnabled` 控制 | 是 | 是 |
| auto dream memory consolidation | 满足配置阈值后，受 `memory.autoDreamEnabled` 控制 | 是 | 是 |
| `USER.md` | 不应自动直接写入 | 不适用 | 不适用 |
| 全局 `AGENTS.md` | 由用户设置 | 不适用 | 不适用 |

## 哪些会进模型上下文

| 来源 | 常规 system prompt | per-turn 临时注入 | compact-only | 不进 prompt |
| --- | --- | --- | --- | --- |
| 全局 `AGENTS.md`，缺失时回退旧 `SOUL.md` | 是 | 否 | 否 | 否 |
| `USER.md` | 是 | 否 | 否 | 否 |
| local rules 有效且未命中凭据检查的事实 | 是 | 否 | 否 | 否 |
| Project Instructions | 是 | 否 | 否 | 否 |
| 旧 `settings.systemPrompt` | 否 | 否 | 否 | 否 |
| Environment/Permission/Skills | 是 | 否 | 否 | 否 |
| Project Memory | 仅 preview 或显式 `memoryContent` | 是 | 否 | 否 |
| Session Memory checkpoint | 否 | 否 | 是 | 否 |
| Session runtime history | 否 | 否 | 否 | 恢复/查询时读取 |
| `credentials.json` | 否 | 否 | 否 | provider/auth 使用 |
| `channel-credentials.json` | 否 | 否 | 否 | 飞书渠道配置与密钥，不进上下文 |

## 建议的排查顺序

当模型行为看起来被“某个记忆”影响时，按这个顺序查：

1. `/context status`：先看每条上下文/记忆线的加载状态、写入时机和注入位置。
2. `/context` 或 context preview：看最终 prompt 分层和内容预览。
3. `/profile status`：查看全局指令和个人记忆的加载、拦截与截断状态。
4. `/facts list`：看当前项目的事实、来源与取代状态；`/context status` 显示有效数量或不可读状态。文件位于 `~/.vykor/local_rules/projects/<项目>-<hash>/facts.json`。
5. `/memory list` / `/memory show <id>`：看项目长期记忆。
6. 当前 repo 的 `CLAUDE.md`、`.claude/CLAUDE.md`、`.claude/rules/*.md`。
7. `settings.json`：查看旧自定义指令、项目记忆开关和权限模式。
8. compact 问题再查 `data/session-memory/<project>-<hash>/<sessionId>.md`。

## 维护原则

- 新增一种会影响模型上下文的来源时，必须在本文增加一行。
- 新增自动写入逻辑时，必须说明是否 best-effort、是否需要 LLM、是否会写敏感信息。
- 凭据、token、API key 只能走 `credentials.json`、飞书 `channel-credentials.json` 或 provider 环境变量，不能写入任何 prompt 文件或 memory。
- 用户长期偏好进 `USER.md`，项目规则进 Project Instructions，环境事实进 local rules，项目决策进 Project Memory，会话连续性进 Session Memory checkpoint。
