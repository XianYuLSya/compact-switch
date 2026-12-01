---
name: compact-switch
description: 防压缩失忆与全角色自主压缩留言工具（适配 Antigravity App/CLI 与 Codex CLI/App）。长对话或团队协作时，用它直读真实上下文 Token 用量、锁定总目标与进度看板（可选绑定团队角色卡）、写下压缩后必须一字不改原样保留的留言（keep），并在上下文过重时由各角色自主触发原地 /compact 续跑或一键恢复。
---

# 压缩开关（Antigravity & Codex 通用版 v1.4.0）

解决长对话自动压缩或手动 `/compact` 把总目标、验收红线和交接细节压丢的问题，让 **Antigravity App、Antigravity CLI (`agy`)、Codex CLI (`codex`)** 上的每个角色都能自己按需压缩并 100% 找回原话：

1. **查看真实用量、绑定常驻项与一键原样恢复（`compact_switch_status`）**：
   - 开局可调 `compact_switch_status({ goal: "...", board: "/path/to/repo/docs/STATUS.md", role: "lead" })` 锁定总目标、进度看板（请传完整绝对路径）与可选团队角色（未显式传 `role` 时支持自动读取 `COMPACT_SWITCH_ROLE`）。
   - **一键原样恢复（`restore: true`）**：在没有 `PreInvocation` 钩子的 CLI 环境（如 Codex CLI）完成压缩后的第 1 步，调用 `compact_switch_status({ restore: true })` 即可直接从磁盘把 **【总目标 + keep 自留原话 + 角色卡 + 看板顶】** 一字不改完整取回！
2. **自主按需压缩与续跑（`compact_switch_compact`）**：
   - **自主原地压缩续跑（默认 `mode: "compact"`，推荐）**：调用 `compact_switch_compact({ keep: "1. 当前身份与进展... 2. 下一步第一件事... 3. 在途事项... 4. 关键路径与提交号...", mode: "compact", continuePrompt: "可选续跑引导" })` 后，按当前宿主操作：
     - **Antigravity App**：调用一次后，已排队就结束本轮；自动压缩暂不可用时先别结束，继续工作，稍后再调。压完首轮会原样注回留存内容和预设续跑指令；原地压缩失败时自动尝试新会话续跑。
     - **Codex App**：结束本轮回复，卡片检测到收尾后凭单次票据自动下发 `/compact`。
     - **Antigravity CLI (`agy`)**：后台守护在本轮收尾后自动调用 `agy --conversation <id> -p "/compact ..."` 原地压缩续跑，压完首轮由 `PreInvocation` 钩子自动注回全部原话。
     - **Codex CLI (`codex`)**：后台守护在本轮 `task_complete` 后自动调用 `codex queue --thread <id> --message "/compact ..." --resume` 入队压缩续跑，压完首步调 `compact_switch_status({ restore: true })` 一键捞回全部原话。
     - **FutureAide 受管 CLI**：状态按子代理独立锁盘，工具尝试写入托管压缩请求。正常汇报，压后可用 `restore: true` 恢复。
   - **仅锁存护盾（`mode: "arm"`）**：只把 `keep` 原话与常驻项锁盘，不主动代发 `/compact`。
   - **主动同模型换新会话（`mode: "handover"` 或 `compact-switch handover`，Antigravity）**：自动继承当前真实模型（`400` 时兜底 `pro`），按 `<基础名字> <数字>` 递增命名（如 `Foo Bar` → `Foo Bar 2` → `Foo Bar 3`，不再叠加 `[续]`）；首轮提示自动附带原会话精确 FutureAide `owner-<32hex>` 供按需 `futureaide_team({ action: "adopt", target })` 一键收编在途团队；在具备桌面 LS 凭据（如运行 `compact-switch handover`）时，后台守护等新会话确认存活后自动静默归档上一棒旧会话，并在同项目同 `<基础名字>` 下仅保留最近创建的 3 个已归档前任（支持 `cleanupOld: "archive" | "delete" | "keep"` 与 `maxArchived: 3`），全程无需新会话模型手动跑命令。MCP 进程缺少桌面 LS 凭据时，由卡片凭单次票据待本轮回复完成后创建新会话。
