# compact-switch（压缩开关）

让 Agent 自己存下目标与进展、一键压缩上下文并原样恢复接着干的极简小工具（Antigravity / Codex / Claude Code 通用）。

## 解决什么问题

任务推进中，前期排查、试错和讨论的过程一旦走完，留着只会白占上下文、干扰后续判断；但直接 `/compact` 又容易把总目标、关键红线和下一步安排压丢。

`compact-switch` 把多端差异与故障兜底全部收进后台代码，对外只给 Agent 露 **不超过 20 字的说明** 和 **两个极简工具**——Agent 判断旧过程对后续没帮助时，自己存下目标与进展调一次压缩、结束本轮，后台即自动完成 `/compact` 并将原话一字不改带回下一轮接着干，全程无需人工盯守，也不刷任何 Token 统计废话。

## Agent 看到的全部内容

| 入口 | Agent 看到的内容 | 调用返回 |
| --- | --- | --- |
| `SKILL.md` | `旧上下文无助后续时，存目标与进展并压缩` | — |
| `compact_switch_status({ goal?, keep?, restore? })` | `保存或取回目标与进展` | `已保存` / 原样内容 |
| `compact_switch_compact({ keep?, goal? })` | `保存进展并排队压缩` | `已排队压缩，请结束本轮` |

## 安装

需要 Node.js ≥ 22（零第三方依赖）。一条命令自动识别本机已安装的 **Antigravity（App / CLI）、Codex（App / CLI）、Claude Code** 并一步配齐：

```sh
git clone https://github.com/XianYuLSya/compact-switch.git
node compact-switch/antigravity/install.mjs
```

仅安装 Claude Code 端可运行 `node compact-switch/antigravity/install.mjs --claude-only`。

## 可选进阶与测试

- **团队看板与角色常驻（可选）**：支持通过 `~/.agents/compact-switch/config.json` 或环境变量绑定项目看板（`board`）与角色卡（`role`），压缩恢复时随 `goal` / `keep` 一并原样带回。
- **运行测试**：先用 `npm ci --prefix antigravity/tests` 安装静态门禁的解析器，再运行 `node --test "antigravity/tests/*.test.mjs"`。

## 交流

QQ 群：**259109974**

## License

MIT © [XianYuLSya](https://github.com/XianYuLSya)
