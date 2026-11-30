# 压缩开关 · Antigravity & Codex 多端通用版（Compact Switch `v1.2.0`）

与仓库根目录的 Claude Code 原生插件一脉相承，面向 **Google Antigravity App / CLI (`agy`)** 与 **OpenAI Codex CLI / App (`codex`)**（Node.js ≥ 22，运行时零第三方依赖），解决长对话自动压缩（`CHECKPOINT`）或 `/compact` 把会话总目标、验收红线和交接细节压丢的问题，让四端全角色都能自己按下原地 `/compact` 开关。

## 核心能力

1. **全角色真实 Token 直读 + 首轮目标兜底 + 高水位提醒**：
   - **Antigravity 端**：直读 `transcript.jsonl` 的真实 `input_tokens + cache_read_tokens` 与模型名；`SessionStart` / `PreInvocation` 钩子首轮自动锁死用户原始目标，平时 **0 额外 Token**；突破预警线（默认 `300,000` tokens，`+80k` 冷却）时自动提醒 Agent 收尾自压。
   - **Codex 端**：按 `CODEX_THREAD_ID` 或当前工作目录 `cwd` 自动匹配 `~/.codex/sessions/` 最新活跃 `rollout-*.jsonl`，直读 OpenAI Responses 最新 `last_token_usage.input_tokens`（不重复叠加 `cached_input_tokens`）、模型名与首轮目标，并支持从 `COMPACT_SWITCH_ROLE` 自动回填角色标识。
2. **自主按需压缩与原样恢复（`compact_switch_compact` + `compact_switch_status`）**：
   - `mode: "compact"`（默认）：写入必留原话 `keep` 并签发单次防重放票据：
     - **App 内嵌 UI 态（Antigravity App / Codex App）**：挂载紧凑内嵌卡片 `ui://compact-switch/compact-card.html`，待本轮收尾落盘后自动代发 `/compact`（历史回看绝不重复触发，受阻时提供一键手动执行与新建同模接力窗按钮）。
     - **Antigravity CLI (`agy`) 态**：后台守护在本轮收尾后自动调用真实 `%LOCALAPPDATA%\agy\bin\agy.exe --conversation <id> -p "/compact ..."` 原地压缩续跑，压完首轮钩子精准识别 `CHECKPOINT` 原样注回总目标与 `keep`（第 2 拍不重复触发）。
     - **Codex CLI (`codex`) 态**：后台守护在本轮 `task_complete` 后自动调用最新 `codex.exe queue --thread <threadId> --message "/compact ..." --resume` 入队压缩续跑；压完后调用 `compact_switch_status({ restore: true })` 一键 100% 原样取回磁盘锁存的【总目标 + `keep` 原话 + 角色卡 + 看板顶】（`COMPACT_SWITCH_MANAGED_CLI` 单回合受管态下自动只锁盘不抢占进程）。
   - `mode: "arm"`：仅锁存防失忆护盾，不主动触发 `/compact`。
   - `mode: "handover"`（或 `compact-switch handover` CLI）：Antigravity 下自动继承当前真实模型（内部模型名 `HTTP 400` 时回退 `pro`）与 `[续] <原标题>` 新建干净会话无缝接力。

## 安装、热重载与测试

在 `plugins/compact-switch` 目录运行（需 Node.js ≥ 22）：

```sh
# 一键部署 Antigravity 插件 + CLI shims + 修复乱码 agy.cmd + 幂等挂载 ~/.codex/config.toml & skills + 热重载 MCP
node antigravity/install.mjs

# 运行全量单元测试
node --test antigravity/tests/agy-compact-switch.test.mjs
```
