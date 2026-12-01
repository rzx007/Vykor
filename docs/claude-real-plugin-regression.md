# Claude Code 真实插件回归

> 状态：历史回归记录（2026-08-26）。

当时使用真实 Claude Code 插件源码走完以下流程。

```text
Claude Code plugin source
  -> detect
  -> inspect
  -> plan
  -> convert
  -> Native validate
  -> installLocalNativePlugin
  -> Runtime discover
```

当前 CI 使用仓内样本验证转换、校验、安装、发现和加载。运行 `pnpm --filter @vykor/plugin-converters test` 可复跑。 [转换器验收测试](../packages/plugin-converters/src/__test__/acceptance.test.ts)

## 样本来源

当时的样本来自 Anthropic 官方 Claude Code 插件目录。

- Repository: `https://github.com/anthropics/claude-plugins-official`
- 固定 commit: `b819188d2eea14e0400556ca29dbd1179a7c595b`
- 本次回归日期：2026-08-26

当时的脚本保存在固定提交中。 [原始回归脚本](https://github.com/rzx007/Vykor/blob/3b20609b410aefd7372c1622c3a89d9ab6e71191/scripts/claude-real-plugin-regression.mjs)

## 样本结果

| 样本 | 覆盖点 | 结果 | 关键观察 |
| --- | --- | --- | --- |
| `frontend-design` | skill-only | passed | 1 个 skill exact 转换，Runtime discover 无 warning。 |
| `commit-commands` | commands | passed | 3 个 command adapted 为 Native skills。 |
| `plugin-dev` | skills + commands + agents | passed | 7 个 skill exact，1 个 command adapted，3 个 agent adapted。 |
| `example-plugin` | skills + command + MCP | passed | 2 个 skill exact，command adapted，`.mcp.json` adapted 为 Native MCP。 |
| `claude-security` | skills + agents + unsupported hook | passed / partial | `UserPromptExpansion` 没有 Native v1 等价事件，报告为 unsupported，没有生成误导性 hook。 |
| `ralph-loop` | commands + unsupported hook | passed / partial | `Stop` 没有 Native v1 等价事件，报告为 unsupported，只生成 command skills。 |
| `explanatory-output-style` | supported hook | passed | hook 文件 adapted 为 Native hooks。 |
| `hookify` | skills + commands + agents + mixed hooks | passed / partial | `PreToolUse` / `PostToolUse` adapted；`Stop` / `UserPromptSubmit` unsupported。 |

所有样本都完成了 `convert -> validate -> install -> Runtime discover`。本轮没有样本生成 Native Tool；这是预期行为。Claude Code 的普通命令、hook 脚本和辅助脚本不能被自动升级成 Vykor Native Tool。

## 本轮修复

真实样本暴露了一个诊断问题：只有 unsupported hook 事件的插件，plan 里仍会把整个 hook 文件标成 `adapted`，但最终不会生成 Native hooks。

已修复为：

- hook 文件只有存在至少一个可映射事件时，才生成 `hooks:<path>` 的 `adapted` plan item；
- unsupported 事件继续逐项输出 `hooks:event:<event>`；
- 已增加单元测试锁住 unsupported-only hook 行为。

## 验收原则

- 真实插件源码只读；转换、inspect、plan 不执行脚本、不启动 MCP、不安装依赖。
- `unsupported` 是正常结果，不是失败；不能为了提高成功率而扩大 Runtime 语义。
- 如果转换产物没有 Native Tool，Runtime discovery 里也不能出现 tool activation。
- 如果未来真实样本开始生成 Native Tool，必须额外验证调用审计、inputSchema 校验、权限批准、超时、取消、并发和输出限制。
