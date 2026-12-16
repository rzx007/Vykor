# 技能管理应用服务

提供本地技能查询、聊天 ZIP 安装、官方技能市场安装和技能卸载。

## 入口与流程

技能管理服务接收应用请求，解析工作目录与技能来源，调用技能能力并将结果返回调用方。

把 ZIP 拖入普通聊天后发送「安装这个技能」，或直接发送「安装 D:\Downloads\example.zip」。默认安装到个人目录，指令末尾加「到当前项目」可安装到该会话所属项目。后台在一条独立排队的运行中处理安装，并按该会话的权限设置确认。获得授权后才读取本机路径或按会话核实 ZIP 附件。

`installArchive` 用技能市场同一套 ZIP 校验解包，识别根目录或唯一一层外目录中的 `SKILL.md`，保留配套文件。完整目录就位后，聊天用回执报告技能名和范围。如果所选范围或当前工作目录已有内容不同的同名技能，保留现有文件并报告冲突。已发布的技能清单从后续回合开始使用，配套模板不会进入技能列表。

市场索引由 [Vykor 技能市场](https://github.com/rzx007/vykor-skills) 维护。安装请求携带技能 ID、版本、ZIP 摘要和安装范围。服务重新读取目录确认版本，校验下载并在临时目录解包。此时可以继续对话。准备完成后，主机在没有对话运行时重新检查安装范围和同名技能，再将完整目录移入个人数据目录的 `skills/` 或已登记项目的 `.vykor/skills/`。

## 状态归属

每份市场安装用技能目录内的 `.vykor-skill-install.json` 保存来源、版本和文件摘要。更新与卸载针对对应目录，遇到手工同名技能或本地文件改动时保留现有文件。更新期间，原版本可在目标目录缺失时用于恢复。新版本就位后，原版本先移入本次安装的临时目录，再从那里清理。

Daemon 在会话 Agent 创建成功后异步启动技能监听，同一目录共享监听和后台读取。已有 Agent 的回合和输入框优先使用最后一次成功发布的工作区技能清单。安装、卸载和手动编辑会在后台触发重读。读盘失败时保留已有清单，确认删除的文件从后续回合中移除。

## 主要文件

| 文件 | 主要接口或用途 |
| --- | --- |
| [skill-management-service.ts](./skill-management-service.ts) | `SkillManagementServiceOptions`、`SkillManagementService`、`createSkillManagementService` |
| [skill-install-command.ts](./skill-install-command.ts) | 将用户指令绑定到本轮安装工具，审批后读取来源并反馈回执 |
| [skill-archive.ts](./skill-archive.ts) | 本地 ZIP 准备及发布、技能目录检查和内容摘要 |
| [skill-marketplace.ts](./skill-marketplace.ts) | 官方索引校验、技能包安装和按目录卸载 |
| [standalone-skill-catalog.ts](./standalone-skill-catalog.ts) | 监听个人和项目技能目录，在后台重读并发布独立技能清单 |

## 测试与维护

技能管理规则与应用接口放在这里；运行时技能发现放在 session/configuration。

测试放在本分类同层的 `__test__/`；覆盖多个子分类的测试放在共同上层的 `__test__/`。迁移文件时同步导入、公开入口和文档链接。

内置 CreateSkill 的个人写入目录通过 `createBundledSkills(this.personalSkillsDir)` 注入；默认使用已选择的数据根，显式 `configDir` 也用于生成说明，不回退到旧 home。用户与插件正文不经过该模板替换。
