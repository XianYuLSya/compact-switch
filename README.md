# compact-switch（压缩开关）

让 Agent 用极简指针保存角色、文档/地图路径、目标与补充要点，一键压缩上下文并干净恢复的工具（Antigravity / Codex / Claude Code 通用）。

## 解决什么问题

任务推进中，前期排查、试错和讨论的过程一旦走完，留着只会白占上下文、干扰后续判断；但直接 `/compact` 又容易把角色、文档/地图入口、核心目标和关键进展压丢。如果把全文、看板或地图节选整段塞进恢复通知，又会浪费大量上下文且与磁盘真源脱节。

首次用 `status` 保存角色、入口和目标。换阶段时直接把新入口交给 `compact`，无需再单独保存。以下三次调用分属不同时间点，Claude Code 的工具名见下表。

```js
compact_switch_status({ role: "验收员", docs: ["约定: docs/spec.md", "旧计划: docs/plan.md"], goal: "验收导出功能", keep: "用户决定仅离线，版本 r7，回执 K17，待答 Q9" })
compact_switch_compact({ replaceDocs: ["约定: docs/spec.md", "验收: docs/check.md"], keep: "用户决定仅离线，版本 r7，回执 K17，待答 Q9，先接 K17" })
compact_switch_status({ restore: true })
```

最后一步仅在压缩后没有看到恢复卡时调用。上例保留约定，移除旧计划，恢复后可凭 K17 接回原任务。**`keep` 每次整段替换**，只换入口时省略它即可保留原话。要改写又记不清旧内容时，先用 `restore: true` 取回。

## Agent 工具与恢复

| 入口 | Agent 看到的内容 | 调用返回 |
| --- | --- | --- |
| MCP `compact_switch_status` / Claude SDK `mcp__compact-switch__status`（`role?`, `docs?`, `replaceDocs?`, `goal?`, `keep?`, `restore?`） | `首次使用先存极简三要素（role/docs/goal），可分批补充或跳过，也可取回已保存内容` | `已保存` / 极简指针卡 |
| MCP `compact_switch_compact({ role?, docs?, replaceDocs?, goal?, keep? })` | `可选更新角色、文档路径、目标或极简补充，并自动压缩续跑` | `停止后自动压缩续跑` |
| Claude SDK `mcp__compact-switch__compact({ role?, docs?, replaceDocs?, goal?, keep? })` | `可选更新角色、文档路径、目标或极简补充，并自动压缩` | `停止后自动压缩` |

- **极简三要素**：`role`（角色名，中英文均可）、`docs`（文档/地图路径数组，每条写明「用途: 路径」防压后不认识，自动追加并按路径去重，传 `[]` 清空）、`goal`（一句话目标）。
- 换阶段用 `replaceDocs: ["目标: docs/目标.md", "当前卡: docs/任务.md"]` 一次替换并去重。需沿用的旧入口也要列出。`docs` 与 `replaceDocs` 只能传一项，任一传 `[]` 都会清空当前会话的文档指针。省略两项保留原列表，替换或清空均不会删除文档文件。Node MCP 收到互斥参数、无效文档列表或非字符串 `keep` 时会拒绝整次更新。
- 命令行用 `save --doc "地图: docs/地图.md"` 追加，用 `save --clear-docs` 清空。要替换列表，用 `save --clear-docs --doc "当前卡: docs/任务.md"`，可连续传多个 `--doc`。只保留最后一个 `--clear-docs` 之后的条目。参数缺值或无法识别时拒绝写入。`--doc` 的路径以 `--` 开头时请加用途前缀。补充以 `--` 开头可写 `--keep="--原话"`。
- 在发起压缩前更新本阶段的入口。已派发的压缩可能在首次恢复时使用派发当时的快照，此后取回的是当前保存的列表。
- **分批补充与跳过**：所有字段均可选，省略保留已存、空串（或 `docs: []`）清除，空白项不在恢复卡中显示。`keep` 只放简短要点，路径标用途，正文留在文件里。
- 仅恢复四块精简指针（`【角色】` / `【文档与地图】` / `【目标】` / `【补充】`），不再灌入角色卡全文、看板正文或活图节选。旧会话遗留的 `constraints` 后台静默兼容恢复。

Antigravity 和 Codex 的软线为 180,000 tokens，Claude 为 140,000。硬线取宿主硬线和窗口的 85% 两者中的较低值，默认 Antigravity 和 Codex 为 250,000，Claude 为 200,000。默认窗口 Antigravity 为 512,000、Claude 为 1,000,000。Codex 读取 rollout 中的窗口，独立 Claude SDK 读取宿主窗口。提示显示已用量、上限、比例和余量，窗口未知时仅显示已用量及未知的上限和余量。

Antigravity App、Antigravity CLI 和 Claude Code 在具备自动执行能力并确认受理时，会在本轮结束后自动压缩。Codex、独立 Claude SDK 和执行器不可用时会发出强提示。可在 `~/.agents/compact-switch/config.json` 用 `contextWindowTokens`、`hardContextTokens` 按 `antigravity`、`codex`、`claude` 覆写窗口或硬线，值为正安全整数。

高水位且宿主未自动受理时，模型收尾当前步骤后自调 MCP `compact_switch_compact` 或独立 Claude SDK `mcp__compact-switch__compact`。Antigravity App 卡片排队后先显示等待，核实原生 `CHECKPOINT` 落盘或新会话接力后显示绿色成功。打断、失败或过期时，卡片显示结果与原因。未落盘时，下一轮钩子和 `status` 共用一次未生效提醒。

## 安装

需要 Node.js ≥ 22（零第三方依赖）。一条命令配齐 **Antigravity（App / CLI）、Codex（App / CLI）、Claude Code**（Codex、Claude Code 仅在本机已有其配置时配置）：

```sh
git clone https://github.com/XianYuLSya/compact-switch.git
node compact-switch/antigravity/install.mjs
```

仅安装 Claude Code 端可运行 `node compact-switch/antigravity/install.mjs --claude-only`。

### 安装位置

代码只装一份，放在宿主中立目录，各宿主从那里引用：

| 位置 | 内容 |
| --- | --- |
| `~/.agents/compact-switch/plugin/` | Node 运行时（MCP 服务、钩子、命令行、App 卡片、技能），Antigravity 与 Codex 共用 |
| `~/.agents/compact-switch/` 下的 `antigravity/`、`codex/`、`claude/`、`config.json` | 各宿主的会话状态与可选配置 |
| `~/.gemini/config/plugins/compact-switch/` | 只放 Antigravity 注册所需的 `plugin.json`、`assets/logo.svg`、技能、`hooks.json`、`mcp_config.json`、`sidecars/app-auto-compact/sidecar.json`，均指向中立目录（Antigravity 只在这里发现插件） |
| `~/.codex/config.toml`、`~/.codex/skills/compact-switch/` | Codex 的 `[mcp_servers.compact-switch]` 与技能；`$CODEX_HOME` 与 `~/.agents/codex-homes/*/` 里仍指向旧副本的 MCP 条目只改路径 |
| `~/.claude/local-plugins/compact-switch/` | Claude Code 的进程内插件（仓库根的 `.claude-plugin`、`hooks`、`types`），经本地市场 `work-workflow` 以 `compact-switch@work-workflow` 启用 |
| `~/.local/bin/compact-switch.cmd`、`compact-switch.ps1` | 命令行入口 |

Claude Code 只用进程内插件：Node 运行时不再给它注册钩子或 MCP，也不装 `~/.claude/skills/compact-switch`（同名技能会占住插件的 `/compact-switch` 命令）。发布前先用 `claude plugin validate` 在一次性配置目录里校验，不通过就不改 Claude Code；找不到 Claude Code 时跳过校验并在输出的 `validation` 里注明。发布后再用 `claude plugin install compact-switch --marketplace ~/.claude/local-plugins --scope user` 登记（全新的 Claude Code 要先这样加上本地市场；已装过则 `claude plugin update compact-switch@work-workflow`），失败只记在 `registration` 里；找不到 Claude Code 时那里给出这条命令。已发布的版本更高时保留不动，确需降级加 `--allow-downgrade`。Claude Code 这一步出错不影响其余宿主，结果记为 `claude.ok: false`；`--skip-claude` 跳过这一步。

从旧版升级直接重跑安装命令：各宿主配置改指中立目录（改前备份）；旧版给 Claude Code 装的 Node 钩子、`compact-switch` MCP 与技能会被移除；旧版放在 `~/.gemini/config/plugins/compact-switch/` 与 `~/.claude/compact-switch/` 的代码副本移到 `~/.agents/compact-switch-install-backups/`。只要还有安装器认得的配置指向旧副本、有在跑的进程从旧副本启动，或列不出在跑的进程，旧副本就先留着，原因写在输出的 `legacyRuntime.deferred`；关闭仍使用旧副本的进程，刷新受影响的宿主后重跑安装命令。外部终端的 `mcpRefresh.reason = "missing_ls_env"` 表示仍需在宿主中重载，并核对新 Sidecar。

1.6.1 安装器在输出的 `backupPath` 下保存本次文件清单 `install.json` 和原始字节。需要撤回或上次安装中断时，运行 `node antigravity/install.mjs --restore "<备份目录>"`。恢复命令校验 SHA-256，恢复已替换或退役的文件，撤回本轮新增文件，保留随后被其他程序修改的文件并列入 `pending`。中立目录的 `repo-meta.json` 记录版本与运行时摘要，同内容复装保留 Sidecar revision。

## 可选进阶与测试

- **角色目录与可选绑定** 通过 `~/.agents/compact-switch/config.json` 或环境变量（`COMPACT_SWITCH_SKILL_DIR`、`COMPACT_SWITCH_ROLE`、`COMPACT_SWITCH_BOARD`）可为角色自动附带 1 行角色卡/当前关路径指针，不灌入正文。Node 与 Claude 0.3.4 均读取 `roleAliases`。例如配置 `{"roleAliases":{"蓝鹭":"builder"}}` 后，`蓝鹭-2` 会绑定 `builder` 角色卡。显式别名按最长前缀优先匹配。
- **运行测试**：Node 用 `node --test "antigravity/tests/*.test.mjs"`。独立 Claude SDK 用 `claude plugin test .`。

## 交流

QQ 群：**259109974**

## License

MIT © [XianYuLSya](https://github.com/XianYuLSya)
