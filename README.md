QQ 交流群：259109974

# 压缩开关（compact-switch）

面向长对话与复杂工程协作的**双端上下文防失忆与自主压缩插件**，同一仓库同时提供：

- **Claude Code 插件**（仓库根目录，当前版本 `0.3.2`）：让主对话里的 Claude 自己发起 `/compact`，把 `keep` 原话一字不改接在摘要后面，并支持将核心目标（`goal`）、进度文档顶部（`board`）或团队角色卡（`role`）常驻在系统提示末尾。
- **Google Antigravity & Codex 多端插件**（[`antigravity/`](antigravity/README.md) 目录，当前版本 `1.4.0`）：同时覆盖 **Antigravity App、Antigravity CLI (`agy`)、Codex CLI / App (`codex`)** 全角色！直读真实上下文 Token 用量、锁存 `keep` 自留原话，支持 App 和独立 CLI 自动原地压缩，以及显式新建同模型接力会话。Antigravity 的 `PreInvocation` 恢复首轮原样注回留言，Codex 可用 `restore: true` 取回。

**开箱即用，不依赖任何私有工作流或额外 skill。** 只用 `keep`、`goal`、`board` 即可完成防失忆压缩与项目状态常驻；如果你有自己的多角色协作规范，也可以通过可选的 `config.json` 或环境变量接入 `role` 角色常驻。

---

## 一、快速安装

### 1. Claude Code 版（仓库根目录）

在装有 Claude Code 的终端运行：

```sh
claude plugin marketplace add XianYuLSya/compact-switch
claude plugin install compact-switch@compact-switch --scope user
```

新开一个 Claude 主对话，说“用压缩开关的 status 看一下插件版本和上下文用量”（若工具启用了延迟加载，Claude 会先用 `ToolSearch` 载入 `mcp__compact-switch__status`）。本版显示 `0.3.2`，并会列出实际加载目录。

### 2. Google Antigravity & Codex 版（`antigravity/` 目录）

需要 Node.js ≥ 22（运行时零第三方依赖）。克隆本仓库后运行安装脚本：

```sh
git clone https://github.com/XianYuLSya/compact-switch.git
node compact-switch/antigravity/install.mjs
```

安装脚本会将插件与内嵌 UI 部署到 `~/.gemini/config/plugins/compact-switch/`，自动生成绑定当前 Node 路径的 `hooks.json` 与 `mcp_config.json`，并在 Antigravity 配置中仅为 `sidecars["compact-switch/app-auto-compact"]` 设置 `enabled: true`，保留其他设置；在 `~/.local/bin/` 写入纯 ASCII 的 `compact-switch.cmd` / `compact-switch.ps1` CLI 入口（若检测到中文用户名导致的乱码 `agy.cmd` 会一并自动修复）；若本机存在 `~/.codex`，还会幂等挂载 `[mcp_servers.compact-switch]` 到 `~/.codex/config.toml` 并同步 `~/.codex/skills/compact-switch`，最后在 Antigravity 终端内自动调用 `RefreshMcpServers` 热重载 MCP 服务。

---

## 二、核心用法

两端围绕相同的四个核心锚点工作，按需组合即可：

| 参数 | 作用 | 是否必填 |
| --- | --- | --- |
| `keep` | 压缩或换新后必须**一字不改逐字保留**的话（如验收红线、下一步第一件事、关键命令与提交号） | 调 `compact` 时必填 |
| `goal` | 本会话不可丢失的核心目标（Antigravity 首轮自动捕获用户请求，也可显式覆盖；Claude 侧传入后常驻系统提示） | 可选 |
| `board` | 任意项目进度/看板 Markdown 文件路径（如 `docs/STATUS.md`、`TODO.md`），自动提取开头至第二个 `# ` 一级标题前的内容（跳过代码块内的 `# `，最多 1,500 字） | 可选 |
| `role` | 团队角色标识（如 `lead`、`reviewer`），从角色目录读取入口文档与角色卡全文常驻 | 可选 |

### Claude Code 端工作流

对 Claude 说：

> 请用压缩开关的 compact 工具压缩当前对话，keep 填「验收要同时检查导入和导出。」（不含引号），board 填 `docs/STATUS.md`。

1. **代发压缩与原话拼接**：Claude 调用 `mcp__compact-switch__compact` 后，插件通过定时器代发一条带随机编号 `[compact-switch:<id>]` 的 `/compact`，等当前轮次结束后执行。系统生成摘要后，插件核对编号并在摘要末尾原样接上一条消息：

   ```text
   【压缩前要求原样保留的话】
   验收要同时检查导入和导出。
   ```

2. **独立常驻门控**：调用 `status` 或 `compact` 时只要设了 `goal`、`board` 或 `role` 任意一项（不必先设 `role`），插件就会在每次组装系统提示（`prompt.compose`）时从磁盘现读对应内容放入末尾；未设任何常驻项的会话只在系统提示末尾放一行简短的通用工具提示。
3. **排队更新与防重**：代发命令排队期间再次调用 `compact`，只会原地替换 `keep` 文字，仍只压缩一次；用户手敲的普通 `/compact` 与系统自动压缩只记录前后 Token 读数，不会误接原话。两个工具仅供主对话使用，子代理调用会被拒绝。
4. **会话内斜杠命令与停用/卸载**：

   | 命令 | 效果 |
   | --- | --- |
   | `/compact-switch` 或 `/compact-switch status` | 查看开关状态、用量及待压要求 |
   | `/compact-switch off` | 暂停本会话：不再加常驻段，已排队的压缩不接原话 |
   | `/compact-switch on` | 恢复本会话的压缩与常驻设置 |

   全局停用运行 `claude plugin disable compact-switch@compact-switch --scope user`（恢复改为 `enable`）；彻底卸载运行：

   ```sh
   claude plugin uninstall compact-switch@compact-switch --scope user
   claude plugin marketplace remove compact-switch
   ```

### Google Antigravity & Codex 端工作流

1. **真实用量直读 + 零操作目标兜底 + 高水位提醒**：Antigravity 首轮自动锁死用户原始目标，普通轮次消耗 **0 额外 Token**，突破预警线（默认 `300,000` tokens）时自动提醒收尾自压；Codex 端自动按 `CODEX_THREAD_ID` 或当前 `cwd` 匹配 `~/.codex/sessions/` 最新 rollout 日志直读真实 `input_tokens` 与模型名（支持 `COMPACT_SWITCH_ROLE` 默认回填角色）。
2. **原地压缩续跑（默认 `mode: "compact"`）**。Agent 调用 `compact_switch_compact({ keep: "...", board: "/path/to/repo/docs/STATUS.md" })` 锁存护盾后，按当前宿主执行。
   - **Antigravity App**。调用一次，已排队就结束本轮。暂不可用时继续工作，稍后再调。压完首轮 `PreInvocation` 原样注回总目标、`keep` 和续跑说明。原地压缩失败时可自动换新。一旦发出续跑消息，后续重试只在同一会话进行。调用 `compact_switch_status` 可查看进度或停止原因。主动新建同模型会话可用 `mode: "handover"`。
   - **Codex App**。结束本轮回复，卡片在收尾后消费单次票据并自动代发 `/compact`。历史回看保留卡片结果。
   - **Antigravity CLI (`agy`)**：后台守护在本轮收尾后自动调用 `agy --conversation <id> -p "/compact ..."` 完成原地压缩续跑，压完首轮 `PreInvocation` 钩子自动把【总目标 + `keep` 原话 + 角色卡/看板顶】原样注回。
   - **Codex CLI (`codex`)**：后台守护在本轮 `task_complete` 后自动调用 `codex queue --thread <id> --message "/compact ..." --resume` 入队压缩续跑；压缩后调用 `compact_switch_status({ restore: true })` 即可一键 100% 原样捞回磁盘锁存的全部内容。
3. **主动同模型换新接力（`mode: "handover"`，Antigravity）**：调用 `compact_switch_compact({ keep: "...", mode: "handover" })` 或运行 `compact-switch handover`，自动继承当前真实模型（`HTTP 400` 时兜底 `pro`）并按 `<基础名字> <数字>`（如 `Foo Bar` → `Foo Bar 2` → `Foo Bar 3`）创建干净接力会话，自动附带原会话 FutureAide `owner-<32hex>` 团队过户指引；在具备桌面 LS 环境时，后台守护等新会话存活后静默归档旧会话，并在同项目同基础名下仅保留最近创建的 3 个已归档会话（支持 `cleanupOld` 与 `maxArchived`）。

---

## 三、可选配置：团队角色常驻（`role`）

当你在 `status` 或 `compact` 中传入 `role`（如 `lead`、`reviewer`）时，Claude 与 Antigravity 两端均按同一套优先级查找角色目录与角色文件：

1. **环境变量（最高优先级，适合单项目覆盖或测试）**：
   - `COMPACT_SWITCH_SKILL_DIR`：角色体系根目录路径；
   - `COMPACT_SWITCH_ROLE_PATTERN`（可选）：角色卡相对路径模板，支持 `{role}` 占位符（如 `team/{role}/ROLE.md`）。
2. **用户级可选配置文件 `~/.agents/compact-switch/config.json`**：

   ```json
   {
     "skillDir": "~/.agents/skills/my-team",
     "entryFile": "SKILL.md",
     "roleFilePattern": "team/{role}/ROLE.md"
   }
   ```

   - `entryFile` 默认为 `"SKILL.md"`（设为空字符串 `""` 可跳过入口文档）。
3. **默认自动探测（提供了 `skillDir` 与 `role`，但未指定 `roleFilePattern` 时）**：
   依次探测：
   `roles/{role}.md` → `team/{role}/ROLE.md` → `team/{role}/SKILL.md` → 若 `team/{role}/` 目录下恰好只有一个 `.md` 文件则自动采用该文件。

---

## 四、已知限制与开销说明（Claude Code 端）

- **系统提示更新时间点**：Claude Code 引擎在首次请求时缓存系统提示，通常在压缩后重新组装系统提示时才换上新读的磁盘文件；若重启进程续接旧会话且第一件事就是手敲 `/compact`，少数情况下可能晚一轮更新（常驻段开头带有本地读取时间戳便于核对）。
- **Token 开销**：未设任何常驻项时，Claude 端仅增加一行简短提示与延迟工具名（约 200 tokens）；启用 `goal` / `board` / `role` 常驻时，开销取决于所选文本字数（命中 Prompt Cache 时按缓存读取计费）。Antigravity 端在普通轮次为 0 额外 Token，仅在高水位预警轮或压缩发生后的恢复轮注入一次。

---

## 五、开发验证与许可证

```sh
# 校验并运行 Claude Code 插件测试
claude plugin validate .
claude plugin test .

# 运行 Google Antigravity 插件测试
node --test "antigravity/tests/*.test.mjs"
```

代码采用 [MIT 许可证](LICENSE)。
