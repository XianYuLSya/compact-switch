# compact-switch（压缩开关）

让 Agent 保存目标与后续所需信息、一键压缩上下文并原样恢复的工具（Antigravity / Codex / Claude Code 通用）。

## 解决什么问题

任务推进中，前期排查、试错和讨论的过程一旦走完，留着只会白占上下文、干扰后续判断；但直接 `/compact` 又容易把总目标、关键红线和下一步安排压丢。

`compact-switch` 提供 **不超过 20 字的技能说明** 和 **两个工具**。手头步骤做完且旧记录已无用时，Agent 调用压缩工具保存目标与后续所需信息。停止后，MCP 入口自动压缩并续跑，Claude SDK 独立插件自动压缩。压缩后的会话会收到保存的原文。

## Agent 看到的全部内容

| 入口 | Agent 看到的内容 | 调用返回 |
| --- | --- | --- |
| `SKILL.md` | `旧记录无用时，只存目标与后续所需并压缩` | — |
| `compact_switch_status({ goal?, keep?, restore? })` | `保存或取回目标与后续所需信息` | `已保存` / 原样内容 |
| MCP `compact_switch_compact({ keep?, goal? })` | `保存后续所需信息并自动压缩续跑` | `停止后自动压缩续跑` |
| Claude SDK `compact({ keep?, goal? })` | `保存后续所需信息并自动压缩` | `停止后自动压缩` |

Antigravity 和 Codex 的提醒阈值为 180,000 Token，Claude Code 为 140,000 Token。Antigravity `PreInvocation` 和 Claude Code `UserPromptSubmit` 首次过线提醒一次，水位较上次提醒每增加 60,000 Token 再提醒一次。回到阈值或完成压缩后，下一次过线重新提醒。状态查询和 Claude 会话提示按当前用量判断。

## 安装

需要 Node.js ≥ 22（零第三方依赖）。一条命令自动识别本机已安装的 **Antigravity（App / CLI）、Codex（App / CLI）、Claude Code** 并一步配齐：

```sh
git clone https://github.com/XianYuLSya/compact-switch.git
node compact-switch/antigravity/install.mjs
```

仅安装 Claude Code 端可运行 `node compact-switch/antigravity/install.mjs --claude-only`。

## 可选进阶与测试

- **团队看板与角色常驻（可选）**：支持通过 `~/.agents/compact-switch/config.json` 或环境变量绑定项目看板（`board`）与角色卡（`role`），压缩恢复时随 `goal` / `keep` 一并原样带回。
- **运行测试**：直接运行 `node --test "antigravity/tests/*.test.mjs"`，无需安装依赖。

## 交流

QQ 群：**259109974**

## License

MIT © [XianYuLSya](https://github.com/XianYuLSya)
