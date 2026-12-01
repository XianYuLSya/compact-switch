---
name: compact-switch
description: 长对话压缩续跑，原样恢复 keep 留言。
---

- 压缩续跑：`compact_switch_compact({ keep: "目标、结论、在途、下一步" })`，keep 逐字恢复。
- Antigravity App 已排队就结束本轮；暂不可用就继续工作，稍后再调。
- 无钩子的 CLI 压缩后第一步调用 `compact_switch_status({ restore: true })`。
- `compact_switch_status({ role, board, goal, restore })` 各项可选，可绑定角色、看板绝对路径和总目标，或恢复常驻内容。`goal: ""` 清除显式目标。
- Antigravity 主动换新接力：调用 `compact_switch_compact({ keep: "...", mode: "handover" })`。
