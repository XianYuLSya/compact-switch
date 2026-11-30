# 压缩开关 · Google Antigravity 版（Compact Switch for Antigravity）

与仓库根目录的 Claude Code 版一脉相承，面向 **Google Antigravity**（Node.js ≥ 22，零第三方依赖），解决长对话自动压缩或手动 `/compact` 把会话总目标、验收红线和交接细节压丢的问题。

## 核心能力

1. **首轮自动锁死总目标（零操作兜底）**：`SessionStart` / `PreInvocation` 钩子在第 1 轮自动从 `transcript.jsonl` 提取并锁定用户的 `<USER_REQUEST>` 原始总目标，哪怕未手动调用工具也不会在自动压缩中丢失目标。
2. **查看真实 Token 用量与留存关键上下文（MCP 工具）**：
   - `compact_switch_status`：直读本会话本地 `transcript.jsonl` 的真实 `input_tokens + cache_read_tokens`，查看峰值与恢复记录；可顺手绑定或更新 `goal`（核心目标）、`board`（进度/状态 Markdown 文件的绝对路径，如 `/path/to/repo/docs/STATUS.md`，自动截取第二个 `# ` 前 ≤6,000 字）及可选 `role`（如 `lead`、`reviewer`）。
   - `compact_switch_compact`：写下压缩或换新后必须**一字不改原样保留的话（`keep`）**：
     - `mode: "arm"`（默认）：原地装填护盾。普通轮次 **0 额外 Token**；一旦检测到 `/compact`、摘要步、上下文 Token 从峰值骤降（≥30% 且 ≥15,000 tokens）或日志重写，下一轮 `PreInvocation` 自动将 **【总目标 + keep 原话 + 已配置的角色卡/看板顶】** 原样注入回上下文。
     - `mode: "handover"`（或运行 `node "$HOME/.gemini/config/plugins/compact-switch/bin/compact-cli.mjs" handover`）：通过本地回环 `ConversationService/CreateConversation` 在当前项目直接新建干净接力会话，把总目标、原话与看板/角色配置同步移交过去无缝续跑。
     - `mode: "inject_now"`：下一轮强制注入一次常驻段与原话。
3. **可选团队角色寻址（`role`）**：
   设置 `role` 时按以下顺序查找入口文件与角色卡：
   - ① 环境变量 `COMPACT_SWITCH_SKILL_DIR`（及可选 `COMPACT_SWITCH_ROLE_PATTERN`，如 `team/{role}/ROLE.md`）；
   - ② 用户级可选配置文件 `~/.agents/compact-switch/config.json`（格式：`{ "skillDir": "~/.agents/skills/my-team", "entryFile": "SKILL.md", "roleFilePattern": "team/{role}/ROLE.md" }`）；
   - ③ 未指定 `roleFilePattern` 时按通用顺序自动探测：`roles/{role}.md` → `team/{role}/ROLE.md` → `team/{role}/SKILL.md` → `team/{role}/` 下唯一的 `.md` 文件。

## 安装、更新与测试

在克隆后的仓库根目录运行（需 Node.js ≥ 22）：

```sh
# 安装或更新至 ~/.gemini/config/plugins/compact-switch/
node antigravity/install.mjs

# 运行单元测试
node --test antigravity/tests/agy-compact-switch.test.mjs
```

安装脚本会自动将插件文件复制到 `~/.gemini/config/plugins/compact-switch/`，并写入带当前 Node 可执行文件路径的 `hooks.json` 与 `mcp_config.json`，新开或刷新 Antigravity 会话即可生效。如需卸载，直接删除 `~/.gemini/config/plugins/compact-switch/` 目录即可。
