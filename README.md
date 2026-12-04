# compact-switch（压缩开关）

让 Agent 保存目标与后续所需信息、一键压缩上下文并原样恢复的工具（Antigravity / Codex / Claude Code 通用）。

## 解决什么问题

任务推进中，前期排查、试错和讨论的过程一旦走完，留着只会白占上下文、干扰后续判断；但直接 `/compact` 又容易把总目标、关键红线和下一步安排压丢。

`compact-switch` 提供一条精简技能说明和两个工具。手头步骤做完且旧记录已无用时，可以保存目标、硬约束和后续所需信息，再发起压缩。压缩后会话会收到保存的原文。

## Agent 看到的全部内容

| 入口 | Agent 看到的内容 | 调用返回 |
| --- | --- | --- |
| `SKILL.md` | `旧记录无用时，只存目标与后续所需并压缩` | — |
| `compact_switch_status({ goal?, constraints?, keep?, restore? })` | `保存或取回目标、硬约束与后续所需` | `已保存` / 原样内容 |
| MCP `compact_switch_compact({ keep?, goal?, constraints? })` | `保存后续所需信息并自动压缩续跑` | `停止后自动压缩续跑` |
| Claude SDK `compact({ keep?, goal?, constraints? })` | `保存后续所需信息并自动压缩` | `停止后自动压缩` |

例如 `compact_switch_status({ constraints: ["保留现有接口路径"] })` 返回 `已保存`。省略 `constraints` 保留原值，传 `[]` 清空。压后会话会在目标下收到独立的「用户硬约束与禁做项」区块。手动输入 `/compact` 时由用户决定何时继续。从第 3 次已确认压缩起，每次压后首轮附一次换窗提醒。

Antigravity 和 Codex 的软线为 180,000 tokens，Claude 为 140,000。硬线取宿主硬线和窗口的 85% 两者中的较低值，默认 Antigravity 和 Codex 为 250,000，Claude 为 200,000。默认窗口 Antigravity 为 512,000、Claude 为 1,000,000。Codex 读取 rollout 中的窗口，独立 Claude SDK 读取宿主窗口。提示显示已用量、上限、比例和余量，窗口未知时仅显示已用量及未知的上限和余量。

Antigravity App、Antigravity CLI 和 Claude Code 在具备自动执行能力并确认受理时，会在本轮结束后自动压缩。Codex、独立 Claude SDK 和执行器不可用时会发出强提示。可在 `~/.agents/compact-switch/config.json` 用 `contextWindowTokens`、`hardContextTokens` 按 `antigravity`、`codex`、`claude` 覆写窗口或硬线，值为正安全整数。

## 安装

需要 Node.js ≥ 22（零第三方依赖）。一条命令自动识别本机已安装的 **Antigravity（App / CLI）、Codex（App / CLI）、Claude Code** 并一步配齐：

```sh
git clone https://github.com/XianYuLSya/compact-switch.git
node compact-switch/antigravity/install.mjs
```

仅安装 Claude Code 端可运行 `node compact-switch/antigravity/install.mjs --claude-only`。

## 可选进阶与测试

- **团队看板与角色常驻（可选）**：支持通过 `~/.agents/compact-switch/config.json` 或环境变量绑定项目看板（`board`）与角色卡（`role`），压缩恢复时随 `goal` / `keep` 一并原样带回。
- **运行测试**：Node 用 `node --test "antigravity/tests/*.test.mjs"`。独立 Claude SDK 用 `claude plugin test .`。

## 交流

QQ 群：**259109974**

## License

MIT © [XianYuLSya](https://github.com/XianYuLSya)
