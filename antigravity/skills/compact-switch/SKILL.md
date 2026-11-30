---
name: compact-switch
description: 防反重力压缩失忆与自主压缩留言工具。长对话或团队协作时，用它查看真实上下文 Token 用量、锁定总目标与进度看板（可选绑定团队角色卡）、写下压缩后必须一字不改原样保留的留言（keep），并在上下文过重时原地装填 /compact 护盾或主动换新会话接力。
---

# 压缩开关（Antigravity 版）

解决 Google Antigravity 自动压缩或 `/compact` 把总目标、关键约束和交接细节压丢的问题：

1. **开局或阶段收口时留话（`compact_switch_status` / `compact_switch_compact`）**：
   - 开局可调 `compact_switch_status({ goal: "...", board: "/path/to/repo/docs/STATUS.md", role: "lead" })` 锁定总目标、进度看板（请传完整绝对路径）与可选团队角色（首轮用户原话也会由 `PreInvocation` 钩子自动兜底捕获；`board` 和 `role` 均为可选）。
   - 每完成一个可交付小节或准备压缩/换新前，调 `compact_switch_compact({ keep: "1. 当前身份与任务... 2. 下一步第一件事... 3. 在途事项... 4. 关键路径与提交号..." })` 写入必须逐字保留的原话。
2. **两种压缩/续跑方式**：
   - **原地护盾（默认 `mode: "arm"`）**：无论何时触发自动压缩（上下文 Token 骤降 ≥30% 且减少 ≥15,000）或用户执行 `/compact`，下一轮 `PreInvocation` 钩子会自动把 **【总目标 + keep 原话 + 已配置的角色卡/看板顶】** 一字不改注入回上下文；未发生压缩的普通轮次 0 额外 Token 开销。
   - **主动一键换新会话（`mode: "handover"` 或 CLI）**：上下文偏重时，可直接调用 `compact_switch_compact({ keep: "...", mode: "handover", title: "续接：..." })`，或在终端（PowerShell / bash / zsh）运行 `node "$HOME/.gemini/config/plugins/compact-switch/bin/compact-cli.mjs" handover --title "续接：..."`，通过本地 `ConversationService` 新建干净会话并将总目标与原话无缝投递过去续跑。
