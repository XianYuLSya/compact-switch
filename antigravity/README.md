# 压缩开关 · Antigravity & Codex 多端通用版（Compact Switch `v1.4.0`）

与仓库根目录的 Claude Code 原生插件一脉相承，面向 **Google Antigravity App / CLI (`agy`)** 与 **OpenAI Codex CLI / App (`codex`)**（Node.js ≥ 22，运行时零第三方依赖），解决长对话自动压缩（`CHECKPOINT`）或 `/compact` 把会话总目标、验收红线和交接细节压丢的问题，让四端都能按需原地压缩与恢复。

## 核心能力

1. **全角色真实 Token 直读 + 首轮目标兜底 + 高水位提醒**：
   - **Antigravity 端**：直读 `transcript.jsonl` 的真实 `input_tokens + cache_read_tokens` 与模型名；`SessionStart` / `PreInvocation` 钩子首轮自动锁死用户原始目标，平时 **0 额外 Token**；突破预警线（默认 `300,000` tokens，`+80k` 冷却）时自动提醒 Agent 收尾自压。
   - **Codex 端**：独立会话按 `CODEX_THREAD_ID` 或当前工作目录 `cwd` 自动匹配 `~/.codex/sessions/` 最新活跃 `rollout-*.jsonl`，直读 OpenAI Responses 最新 `last_token_usage.input_tokens`（不重复叠加 `cached_input_tokens`）、模型名与首轮目标，并支持从 `COMPACT_SWITCH_ROLE` 自动回填角色标识。
2. **自主按需压缩与原样恢复（`compact_switch_compact` + `compact_switch_status`）**：
   - `mode: "compact"`（默认）写入必留原话 `keep`，再按宿主执行压缩。
     - **Antigravity 桌面端**。调用一次，已排队就结束本轮。暂不可用时继续工作，稍后再调。压完首轮 `PreInvocation` 原样注回总目标、`keep`、预设续跑指令和已配置的角色卡与看板顶。原地压缩失败时可自动换新。一旦发出续跑消息，插件只在该会话空闲后重试，次数耗尽时可从 `compact_switch_status` 查看原因。显式 `mode: "handover"` 可主动换新。
     - **Codex App**：卡片等待本轮收尾，消费单次票据并自动下发 `/compact`。
     - **Antigravity CLI (`agy`) 态**：后台守护在本轮收尾后自动调用真实 `%LOCALAPPDATA%\agy\bin\agy.exe --conversation <id> -p "/compact ..."` 原地压缩续跑，压完首轮钩子精准识别 `CHECKPOINT` 原样注回总目标与 `keep`（第 2 拍不重复触发）。
     - **Codex CLI (`codex`) 态**：后台守护在本轮 `task_complete` 后自动调用最新 `codex.exe queue --thread <threadId> --message "/compact ..." --resume` 入队压缩续跑；压完后调用 `compact_switch_status({ restore: true })` 一键 100% 原样取回磁盘锁存的【总目标 + `keep` 原话 + 角色卡 + 看板顶】（`COMPACT_SWITCH_MANAGED_CLI` 单回合受管态下自动只锁盘不抢占进程）。
   - `mode: "arm"`：仅锁存防失忆护盾，不主动触发 `/compact`。
   - `mode: "handover"`（或 `compact-switch handover` CLI）：Antigravity 在有桌面 LS 凭据时，继承当前真实模型（`HTTP 400` 时回退 `pro`）并按 `<基础名字> <数字>`（如 `Foo Bar` → `Foo Bar 2` → `Foo Bar 3`）创建接力会话，提示词内置原会话 `owner-<32hex>` 供按需 `futureaide_team({ action: "adopt" })` 过户团队；后台守护确认新会话存活后自动静默归档前任会话，并在同一 `projectId` 同 `<基础名字>` 下仅保留最近创建的 3 个已归档会话（超出自动物理删除并清理本地状态，支持 `cleanupOld` 与 `maxArchived`）。MCP 卡片在缺少桌面 LS 凭据时等待本轮回复完成，再凭单次票据向宿主请求新会话。
3. 看板顶默认最多 1,500 字，可用 `COMPACT_SWITCH_BOARD_LIMIT` 设置正整数上限。当上下文达到 250,000 tokens 且 `keep` 缺失或已满 1 小时未更新时，状态工具和 Antigravity 钩子提示刷新。
4. FutureAide 受管 CLI 从专属轮次目录解析会话 ID，首拍使用代理隔离键。压缩工具锁存状态并尝试写入 `compact-switch-request.json`，供上游处理。

## 安装、热重载与测试

首次从 1.2.x 升级时，宿主需重新启动 MCP 服务以加载新的 stdio 路由。1.3.0 的常驻进程会检测工具实现和卡片文件的更新，并通知宿主刷新资源。

在 `plugins/compact-switch` 目录运行（需 Node.js ≥ 22）：

```sh
# 一键部署 Antigravity 插件 + CLI shims + 修复乱码 agy.cmd + 幂等挂载 ~/.codex/config.toml & skills + 热重载 MCP
node antigravity/install.mjs

# 运行全量单元测试
node --test "antigravity/tests/*.test.mjs"
```

正式安装会在 Antigravity 配置的 `sidecars["compact-switch/app-auto-compact"]` 中设定 `enabled: true`，保留其他设置。
