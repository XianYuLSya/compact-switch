#!/usr/bin/env node
// Zero-dependency MCP stdio server for compact-switch v1.2.0 (Antigravity App/CLI + Codex CLI/App).
// Exposes:
//   - compact_switch_status        : read real token usage + pinned goal/role/board/keep + `restore: true` full verbatim recovery
//   - compact_switch_compact       : self-decided in-place `/compact` (MCP App card OR detached CLI daemon) / arm / handover
//   - compact_switch_consume_ticket: app-only single-use ticket poller & anti-replay guard
//   - Resource ui://compact-switch/compact-card.html (MIME text/html;profile=mcp-app)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  PLUGIN_VERSION,
  armPendingCompactTicket,
  buildCompactSlashCommand,
  buildHandoverPrompt,
  buildResidentPayload,
  consumePendingCompactTicket,
  detectHost,
  inspectHostTranscript,
  isManagedSingleTurnCli,
  isSafeConversationId,
  loadSessionState,
  performProactiveHandover,
  safeReadTextFile,
  saveSessionState,
} from './core.mjs';

export const COMPACT_CARD_URI = 'ui://compact-switch/compact-card.html';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

const DEFAULT_HOST = detectHost({ argv: process.argv.slice(2), env: process.env });
let clientSupportsMcpUi = false;

const TOOLS = [
  {
    name: 'compact_switch_status',
    description:
      '查看当前会话（Antigravity 或 Codex）的真实上下文 Token 用量、当前模型、已锁定的总目标、可选团队角色与进度看板路径、给自己留的必留原话（keep）及历史压缩恢复次数。也可顺手更新 goal / board / role；传 `restore: true` 可一键将磁盘锁存的完整【总目标 + keep 原话 + 角色卡 + 看板顶】原样返回。',
    inputSchema: {
      type: 'object',
      properties: {
        goal: {
          type: 'string',
          description: '可选：显式锁定/更新本会话不可丢失的总目标',
        },
        board: {
          type: 'string',
          description: '可选：绑定项目看板或进度 Markdown 文件的完整绝对路径（如 /path/to/repo/docs/STATUS.md）',
        },
        role: {
          type: 'string',
          description: '可选：绑定团队角色标识（如 lead、reviewer；未设时可自动读取 COMPACT_SWITCH_ROLE）',
        },
        paused: {
          type: 'boolean',
          description: '可选：true 暂停本会话自动注入，false 恢复',
        },
        restore: {
          type: 'boolean',
          description:
            '可选：true 时直接将磁盘锁存的完整【总目标 + keep 自留原话 + 角色卡 + 看板顶】原样返回（适用于无 PreInvocation 钩子的 CLI 压缩后一键 100% 捞回全部原话）',
        },
      },
    },
  },
  {
    name: 'compact_switch_compact',
    description:
      '自己决定压缩/换新并给自己留言（防上下文压缩丢目标失忆）：写入压缩后必须一字不改原样保留的 `keep` 留言（当前职责、进行中的任务、下一步第一件事、在途事项、关键路径与提交号）。mode="compact"（默认）在你用一两句话结束本轮回复后自动触发原地 `/compact` 续跑（App 端由内嵌卡片自动下发，Antigravity CLI / Codex CLI 端由后台守护自动恢复触发）；mode="arm" 仅锁存留言护盾不主动触发压缩；mode="handover" 立即自建同模型干净接力会话续跑（Antigravity）。',
    inputSchema: {
      type: 'object',
      properties: {
        keep: {
          type: 'string',
          description:
            '压缩或换新后必须一字不改原样留给自己的话（建议写清：当前身份与任务、下一步第一件事、在途事项、关键路径与提交号）',
        },
        goal: {
          type: 'string',
          description: '可选：本会话不可丢失的总目标（不填则沿用已锁定目标或首轮用户原话）',
        },
        board: {
          type: 'string',
          description: '可选：项目看板或进度 Markdown 文件的完整绝对路径（如 /path/to/repo/docs/STATUS.md）',
        },
        role: {
          type: 'string',
          description: '可选：团队角色标识（如 lead、reviewer）',
        },
        mode: {
          type: 'string',
          enum: ['compact', 'arm', 'handover', 'inject_now'],
          description:
            'compact（默认）：锁存护盾并在你结束本轮回复后自动触发原地 /compact 续跑；arm：仅锁存防失忆护盾不主动压缩；handover：立即新建同模型干净接力会话续跑；inject_now：下一轮立即强制注入一次常驻段与原话',
        },
        continuePrompt: {
          type: 'string',
          description: '可选：mode="compact" 自动触发 /compact 后引导自己在下一轮继续执行的具体提示语',
        },
        title: {
          type: 'string',
          description: 'mode="handover" 时新接力会话的标题（可选，省略则自动读取原标题生成 `[续] <原标题>`）',
        },
        model: {
          type: 'string',
          description: 'mode="handover" 时新会话模型（可选，省略则自动继承当前会话真实模型，400 时回退 pro）',
        },
      },
      required: ['keep'],
    },
    _meta: {
      ui: {
        resourceUri: COMPACT_CARD_URI,
        visibility: ['model', 'app'],
      },
    },
  },
  {
    name: 'compact_switch_consume_ticket',
    description:
      'Internal MCP App helper tool: polls conversation idle state and atomically consumes a single-use auto-compact ticket so reopened history views never replay `/compact`.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['poll_and_consume', 'report'],
        },
        ticket: {
          type: 'string',
        },
        conversationId: {
          type: 'string',
        },
        reportStatus: {
          type: 'string',
        },
        detail: {
          type: 'string',
        },
        force: {
          type: 'boolean',
        },
      },
      required: ['action', 'ticket'],
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
];

function resolveCardHtmlPath() {
  const custom = process.env.COMPACT_SWITCH_CARD_HTML?.trim();
  if (custom) return path.resolve(custom);
  return path.resolve(import.meta.dirname, '..', 'ui', 'compact-card.html');
}

function resolveEffectiveHost(msg) {
  const meta = msg?.params?._meta;
  if (typeof meta?.['antigravity.google/conversation_id'] === 'string' && meta['antigravity.google/conversation_id'].trim()) {
    return 'antigravity';
  }
  return DEFAULT_HOST;
}

function resolveSessionContext(msg, explicitId) {
  const host = resolveEffectiveHost(msg);
  if (host === 'codex') {
    const requestedId =
      typeof explicitId === 'string' && isSafeConversationId(explicitId.trim())
        ? explicitId.trim()
        : process.env.CODEX_THREAD_ID?.trim() || '';
    const transcript = inspectHostTranscript({
      host: 'codex',
      conversationId: requestedId || undefined,
      cwd: process.cwd(),
      env: process.env,
    });
    const convId = transcript.threadId || requestedId || 'codex-default';
    const hasRealSessionId = Boolean(
      convId && convId !== 'codex-default' && convId !== 'default-session'
    );
    return { host, convId, transcript, hasRealSessionId };
  }

  let convId = '';
  if (typeof explicitId === 'string' && isSafeConversationId(explicitId.trim())) {
    convId = explicitId.trim();
  } else {
    const meta = msg?.params?._meta;
    const fromMeta =
      typeof meta?.['antigravity.google/conversation_id'] === 'string'
        ? meta['antigravity.google/conversation_id'].trim()
        : '';
    convId = fromMeta || process.env.ANTIGRAVITY_CONVERSATION_ID?.trim() || 'default-session';
  }
  const transcript = inspectHostTranscript({
    host: 'antigravity',
    conversationId: convId,
    cwd: process.cwd(),
    env: process.env,
  });
  const hasRealSessionId = Boolean(convId && convId !== 'default-session');
  return { host, convId, transcript, hasRealSessionId };
}

function spawnDetachedCliAutoCompact({ host, convId, ticket }) {
  if (process.env.COMPACT_SWITCH_DISABLE_CLI_DAEMON === '1') {
    return { spawned: false, reason: 'disabled_by_env' };
  }
  try {
    const daemonScript = path.resolve(import.meta.dirname, '..', 'bin', 'cli-auto-compact.mjs');
    const targetCwd = process.cwd();
    const child = spawn(
      process.execPath,
      [daemonScript, '--host', host, '--id', convId, '--ticket', ticket, '--cwd', targetCwd],
      {
        // Use os.tmpdir() as daemon's own process cwd on Windows so a background poller
        // NEVER locks the user's project/worktree directory handle!
        cwd: path.dirname(daemonScript),
        env: process.env,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }
    );
    child.unref();
    return { spawned: true, pid: child.pid };
  } catch (err) {
    return { spawned: false, error: err?.message || 'spawn_failed' };
  }
}

function validateAndResolveBoardPath(rawBoard) {
  const b = rawBoard.trim();
  if (!path.isAbsolute(b)) {
    const candidate = path.resolve(process.cwd(), b);
    let existsAsFile = false;
    try {
      existsAsFile = fs.statSync(candidate).isFile();
    } catch {
      existsAsFile = false;
    }
    if (!existsAsFile) {
      throw new Error(
        `MCP 子进程工作目录未必是项目根目录，相对路径 "${b}" 在当前目录（${process.cwd()}）下不存在；请传入 board 的完整绝对路径。`
      );
    }
    return candidate;
  }
  const normalized = path.normalize(b);
  try {
    if (fs.statSync(normalized).isDirectory()) {
      throw new Error(`board 须指向 Markdown 文件而非目录，收到：${normalized}`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('board 须指向')) throw err;
  }
  return normalized;
}

/**
  * Validate all incoming updates first so invalid fields never partially mutate or corrupt persisted state.
  */
function applyUpdates(state, args) {
  let nextRole;
  let nextBoard;
  let nextGoal;
  let nextPaused;

  if (typeof args.role === 'string' && args.role.trim()) {
    const r = args.role.trim();
    if (!/^[A-Za-z0-9_-]+$/.test(r)) {
      throw new Error(`role 只能包含字母、数字、下划线或连字符（如 lead、reviewer），收到：${r}`);
    }
    nextRole = r;
  }
  if (typeof args.board === 'string' && args.board.trim()) {
    nextBoard = validateAndResolveBoardPath(args.board);
  }
  if (typeof args.goal === 'string' && args.goal.trim()) {
    nextGoal = args.goal.trim();
  }
  if (typeof args.paused === 'boolean') {
    nextPaused = args.paused;
  }

  let changed = false;
  if (nextRole !== undefined) {
    state.role = nextRole;
    changed = true;
  }
  if (nextBoard !== undefined) {
    state.board = nextBoard;
    changed = true;
  }
  if (nextGoal !== undefined) {
    state.goal = nextGoal;
    changed = true;
  }
  if (nextPaused !== undefined) {
    state.paused = nextPaused;
    changed = true;
  }
  return changed;
}

function formatStatusReport(host, convId, state, transcript, resident) {
  const peak = Math.max(state.peakContextTokens || 0, transcript.maxContextTokensSeen || 0);
  const ctxStr =
    transcript.latestContextTokens > 0
      ? `${transcript.latestContextTokens.toLocaleString('en-US')} tokens（历史峰值 ${peak.toLocaleString('en-US')} tokens，日志 ${(transcript.bytes / 1024).toFixed(1)} KB / ${transcript.lineCount} 行）`
      : peak > 0
        ? `刚完成压缩待新轮读数（历史峰值 ${peak.toLocaleString('en-US')} tokens，日志 ${(transcript.bytes / 1024).toFixed(1)} KB / ${transcript.lineCount} 行）`
        : '尚无 token 读数（首轮或新会话）';

  const hostTitle = host === 'codex' ? 'Codex' : 'Antigravity';
  const guardDesc =
    host === 'codex'
      ? '开启（真实 rollout Token 直读 + CLI/App 自主触发 /compact + restore 一键原样恢复）'
      : '开启（自动捕获首轮目标 + 高水位预警 + 自动检测压缩并原样恢复）';

  const lines = [
    `压缩开关（${hostTitle} v${PLUGIN_VERSION}）｜会话：${convId}${transcript.model ? `｜模型：${transcript.model}` : ''}`,
    `- 当前上下文用量：${ctxStr}`,
    `- 守护状态：${state.paused ? '已暂停' : guardDesc}`,
    `- 锁定总目标：${(state.goal || state.autoGoal) ? `${[...(state.goal || state.autoGoal)].slice(0, 100).join('')}${[...(state.goal || state.autoGoal)].length > 100 ? '…' : ''}` : '待首轮自动捕获'}`,
    `- 角色 / 看板：role=${state.role ?? '未报'} ｜ board=${state.board ?? '未设'}`,
    `- 自留原话（keep）：${state.keep ? `已存（${[...state.keep].length} 字，更新于 ${state.keepUpdatedAt ?? '未知'}）` : '未存'}`,
    ...(host === 'antigravity'
      ? [
          `- 已拦截恢复压缩次数：${state.compactionCount || 0}${state.lastInjectedReason ? `（上次原因：${state.lastInjectedReason}）` : ''}`,
        ]
      : []),
    `- 恢复包总字数：${resident.totalChars.toLocaleString('en-US')} 字（${resident.parts.map((p) => `${p.label}:${p.chars}字${p.note ? `[${p.note}]` : ''}`).join('，') || '无'}）`,
  ];
  return lines.join('\n');
}

async function handleToolCall(name, args = {}, msg) {
  if (name === 'compact_switch_consume_ticket') {
    const { host, convId } = resolveSessionContext(msg, args.conversationId);
    const res = consumePendingCompactTicket({
      host,
      conversationId: convId,
      ticket: typeof args.ticket === 'string' ? args.ticket : '',
      action: args.action === 'report' ? 'report' : 'poll_and_consume',
      force: Boolean(args.force),
      reportStatus: typeof args.reportStatus === 'string' ? args.reportStatus : undefined,
      detail: typeof args.detail === 'string' ? args.detail : undefined,
      cwd: process.cwd(),
      env: process.env,
    });
    return {
      content: [{ type: 'text', text: JSON.stringify(res) }],
      structuredContent: res,
    };
  }

  const { host, convId, transcript, hasRealSessionId } = resolveSessionContext(msg);
  const state = loadSessionState(convId, process.env, host);
  if (!state.autoGoal && transcript.firstUserRequest) {
    state.autoGoal = transcript.firstUserRequest;
  }
  if (transcript.latestContextTokens > (state.peakContextTokens || 0)) {
    state.peakContextTokens = transcript.latestContextTokens;
  }

  if (name === 'compact_switch_status') {
    applyUpdates(state, args);
    saveSessionState(convId, state, process.env, host);
    const resident = buildResidentPayload(state, process.env);
    const statusText = formatStatusReport(host, convId, state, transcript, resident);
    if (args.restore === true) {
      const restoredBody =
        resident.text || '（当前会话尚未锁存总目标、keep 自留原话或角色/看板常驻项。）';
      return {
        content: [{ type: 'text', text: `${statusText}\n\n${restoredBody}` }],
      };
    }
    return {
      content: [{ type: 'text', text: statusText }],
    };
  }

  if (name === 'compact_switch_compact') {
    const keep = typeof args.keep === 'string' ? args.keep.trim() : '';
    if (!keep) throw new Error('keep 不能为空：请写明压缩后必须一字不改留给自己的话。');
    applyUpdates(state, args);
    state.keep = keep;
    state.keepUpdatedAt = new Date().toISOString();

    const mode = args.mode || 'compact';
    const keepChars = [...keep].length;

    if (mode === 'inject_now') {
      state.armImmediateInject = true;
    }

    let pending = null;
    if (mode === 'compact') {
      pending = armPendingCompactTicket({
        host,
        state,
        transcript,
        continuePrompt: args.continuePrompt,
      });
    } else if (state.pendingCompact && !state.pendingCompact.consumedAt) {
      state.pendingCompact.consumedAt = new Date().toISOString();
    }

    saveSessionState(convId, state, process.env, host);
    const resident = buildResidentPayload(state, process.env);
    const handoverPrompt = buildHandoverPrompt({ conversationId: convId, state, env: process.env });
    const slashCommand =
      pending?.slashCommand || buildCompactSlashCommand({ host, state, continuePrompt: args.continuePrompt });

    if (mode === 'handover') {
      if (host === 'codex') {
        return {
          content: [
            {
              type: 'text',
              text: [
                `自留原话与常驻项已在 Codex 会话（${convId}）安全锁盘（共 ${resident.totalChars.toLocaleString('en-US')} 字）！`,
                `- Codex 端推荐使用默认 \`mode: "compact"\` 原地自动入队压缩续跑，并在压完首轮调 \`compact_switch_status({ restore: true })\` 一键原样取回全部留言。`,
              ].join('\n'),
            },
          ],
          structuredContent: {
            mode: 'handover',
            host,
            conversationId: convId,
            newConversationId: null,
            model: transcript.model || null,
            keepChars,
            residentChars: resident.totalChars,
            contextTokens: transcript.latestContextTokens,
            slashCommand,
            handoverPrompt,
          },
        };
      }

      try {
        const res = await performProactiveHandover({
          conversationId: convId,
          state,
          transcript,
          title: args.title,
          model: args.model,
          env: process.env,
        });
        return {
          content: [
            {
              type: 'text',
              text: [
                `已完成主动同模换新接力！新会话 ID：${res.newConversationId ?? '已创建'}（模型：${res.model ?? 'pro'}${res.title ? `，标题：${res.title}` : ''}）`,
                `- 原样移交总字数：${resident.totalChars.toLocaleString('en-US')} 字（含总目标 + keep 自留原话 + 常驻角色/看板）`,
                `- 当前旧会话的防失忆护盾也已同步落盘。`,
              ].join('\n'),
            },
          ],
          structuredContent: {
            mode: 'handover',
            host,
            conversationId: convId,
            newConversationId: res.newConversationId || null,
            model: res.model || null,
            title: res.title || null,
            keepChars,
            residentChars: resident.totalChars,
            contextTokens: transcript.latestContextTokens,
            slashCommand,
            handoverPrompt,
          },
        };
      } catch (err) {
        return {
          content: [
            {
              type: 'text',
              text: [
                `自留原话与总目标已安全锁盘（共 ${resident.totalChars.toLocaleString('en-US')} 字），但 MCP 子进程未拿到桌面 LS 令牌直接建新窗：${err.message}`,
                `可任选其一立即完成压缩/换新：`,
                `1. 在 run_command 执行：compact-switch handover`,
                `2. 或在卡片上点击「新建同模接力窗」/「立即执行 /compact」（PreInvocation 钩子会在压完第一轮把你的原话与总目标一字不漏塞回！）。`,
              ].join('\n'),
            },
          ],
          structuredContent: {
            mode: 'handover',
            host,
            conversationId: convId,
            newConversationId: null,
            model: transcript.model || null,
            keepChars,
            residentChars: resident.totalChars,
            contextTokens: transcript.latestContextTokens,
            slashCommand,
            handoverPrompt,
          },
        };
      }
    }

    if (mode === 'compact') {
      let triggerGuidance;
      let cliDaemon = { spawned: false };

      if (clientSupportsMcpUi && host === 'antigravity') {
        triggerGuidance = [
          `- Antigravity 桌面端自主清零上下文（双保险已就绪）：`,
          `  1) **推荐同模精准接力**：现在直接在 \`run_command\` 执行一句零参数 \`compact-switch handover --archive-current\`，立即锁定当前真实模型（${transcript.model || 'pro'}）继承原标题开启干净新会话续跑并归档旧窗；`,
          `  2) **无命令自动兜底**：若直接结束本轮回复，内嵌卡片检测到空闲后也会自动通过 \`target: "new"\` 拉起同项目干净接力新会话（若仅想留在当前旧窗等系统自动压缩，请传 \`mode: "arm"\`）。`,
        ].join('\n');
      } else if (clientSupportsMcpUi) {
        triggerGuidance = `- 自动压缩已就绪（内嵌 MCP App 卡片单次票据已签发）：请立即用一两句话向用户收尾并**直接结束本轮回复**（不要再调用其他工具），卡片检测到本轮收尾落盘后将自动下发 \`/compact\` 并无缝续跑！`;
      } else if (isManagedSingleTurnCli(process.env)) {
        triggerGuidance = `- 当前处于单回合受管 CLI 态（COMPACT_SWITCH_MANAGED_CLI）：防失忆留言与常驻项已安全锁盘（未拉起抢占式后台压缩）；下一回合或压缩后可直接调 \`compact_switch_status({ restore: true })\` 完整取回。`;
      } else if (hasRealSessionId) {
        cliDaemon = spawnDetachedCliAutoCompact({
          host,
          convId,
          ticket: pending.ticket,
        });
        if (cliDaemon.spawned) {
          const driverDesc =
            host === 'codex'
              ? `codex queue --thread ${convId} --resume`
              : `agy --conversation ${convId} -p "/compact ..."`;
          triggerGuidance = `- CLI 后台自动压缩守护已启动（将通过 \`${driverDesc}\` 触发）：请立即用一两句话收尾并**直接结束本轮回复**（不要再调用其他工具），本轮落盘空闲后将自动执行原地 \`/compact\` 并续跑！`;
        } else {
          triggerGuidance = `- 后台守护未能拉起（${cliDaemon.error || cliDaemon.reason || '未知'}）：防失忆留言已锁盘，请直接执行 \`/compact\`，压完后用 \`compact_switch_status({ restore: true })\` 原样取回。`;
        }
      } else {
        triggerGuidance = `- 未检测到活跃会话 ID：防失忆留言已安全锁盘，执行 \`/compact\` 后可调 \`compact_switch_status({ restore: true })\` 一键 100% 取回原话。`;
      }

      const recoveryNote =
        host === 'codex'
          ? `- 压完后首轮请调用 \`compact_switch_status({ restore: true })\` 一键原样捞回【总目标 + keep 原话 + 角色卡 + 看板顶】。`
          : `- 压完后首轮 PreInvocation 钩子会自动把【总目标 + keep 原话 + 已配置的角色卡/看板顶】一字不改注入回来（也可随时调 \`compact_switch_status({ restore: true })\` 查看）。`;

      return {
        content: [
          {
            type: 'text',
            text: [
              `已锁死压缩防失忆留言并装填自动原地压缩（宿主：${host}，模式：compact，恢复包共 ${resident.totalChars.toLocaleString('en-US')} 字）！`,
              `- 当前上下文：${transcript.latestContextTokens.toLocaleString('en-US')} tokens${transcript.model ? `（模型：${transcript.model}）` : ''}`,
              triggerGuidance,
              recoveryNote,
            ].join('\n'),
          },
        ],
        structuredContent: {
          mode: 'compact',
          host,
          conversationId: convId,
          ticket: pending.ticket,
          cliDaemonSpawned: Boolean(cliDaemon.spawned),
          slashCommand: pending.slashCommand,
          handoverPrompt,
          keepChars,
          residentChars: resident.totalChars,
          contextTokens: transcript.latestContextTokens,
          model: transcript.model || null,
          role: state.role || null,
          hasBoard: Boolean(state.board),
        },
      };
    }

    return {
      content: [
        {
          type: 'text',
          text: [
            `已锁死压缩防失忆留言（宿主：${host}，模式：${mode}，恢复包共 ${resident.totalChars.toLocaleString('en-US')} 字）！`,
            `- 当前上下文：${transcript.latestContextTokens.toLocaleString('en-US')} tokens`,
            host === 'codex'
              ? `- 效果：防失忆留言与常驻项已锁盘；压缩后随时调用 \`compact_switch_status({ restore: true })\` 即可原样取回全部内容。`
              : `- 效果：① 无论何时反重力触发自动压缩（CHECKPOINT / Token 骤降）或执行 \`/compact\`，下一轮 PreInvocation 钩子都会自动把【总目标 + 这段 keep 原话 + 已配置的角色卡/看板顶】一字不改注入回来；② 如需自动触发原地压缩请传 \`mode: "compact"\`，或运行 \`compact-switch handover\` 建新窗接力。`,
          ].join('\n'),
        },
      ],
      structuredContent: {
        mode,
        host,
        conversationId: convId,
        slashCommand,
        handoverPrompt,
        keepChars,
        residentChars: resident.totalChars,
        contextTokens: transcript.latestContextTokens,
        model: transcript.model || null,
      },
    };
  }

  throw new Error(`Unknown tool: ${name}`);
}

function sendJsonRpc(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function dispatchMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.method === 'initialize') {
    clientSupportsMcpUi = Boolean(msg.params?.capabilities?.extensions?.['io.modelcontextprotocol/ui']);
    sendJsonRpc({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || '2024-11-05',
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: { name: 'compact-switch', version: PLUGIN_VERSION },
      },
    });
    return;
  }
  if (msg.method === 'notifications/initialized' || msg.id === undefined) {
    return;
  }
  if (msg.method === 'ping') {
    sendJsonRpc({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'resources/list') {
    sendJsonRpc({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        resources: [
          {
            uri: COMPACT_CARD_URI,
            name: 'Compact Switch Auto-Compact Card',
            description: 'Inline MCP App card that waits for turn completion and triggers in-place `/compact` once.',
            mimeType: MCP_APP_MIME_TYPE,
            _meta: {
              ui: {
                prefersBorder: true,
              },
            },
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'resources/read') {
    const uri = msg.params?.uri;
    if (uri !== COMPACT_CARD_URI) {
      sendJsonRpc({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32602, message: `Unknown resource URI: ${uri}` },
      });
      return;
    }
    const htmlPath = resolveCardHtmlPath();
    const readRes = safeReadTextFile(htmlPath);
    if (!readRes.ok) {
      sendJsonRpc({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32603, message: `Failed to read UI resource (${htmlPath}): ${readRes.error}` },
      });
      return;
    }
    sendJsonRpc({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        contents: [
          {
            uri: COMPACT_CARD_URI,
            mimeType: MCP_APP_MIME_TYPE,
            text: readRes.text,
            _meta: {
              ui: {
                prefersBorder: true,
              },
            },
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'tools/list') {
    sendJsonRpc({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
    return;
  }
  if (msg.method === 'tools/call') {
    try {
      const result = await handleToolCall(msg.params?.name, msg.params?.arguments ?? {}, msg);
      sendJsonRpc({ jsonrpc: '2.0', id: msg.id, result });
    } catch (err) {
      sendJsonRpc({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          isError: true,
          content: [{ type: 'text', text: `compact-switch error: ${err.message}` }],
        },
      });
    }
    return;
  }
  sendJsonRpc({
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: `Method not found: ${msg.method}` },
  });
}

let rawBuffer = Buffer.alloc(0);
let dispatchChain = Promise.resolve();

function enqueueDispatch(msgObj) {
  dispatchChain = dispatchChain.then(() => dispatchMessage(msgObj)).catch(() => {});
}

process.stdin.on('data', (chunk) => {
  const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
  rawBuffer = rawBuffer.length === 0 ? bufChunk : Buffer.concat([rawBuffer, bufChunk]);

  while (rawBuffer.length > 0) {
    // Strip leading CR/LF whitespace between frames
    let start = 0;
    while (start < rawBuffer.length && (rawBuffer[start] === 0x0d || rawBuffer[start] === 0x0a)) {
      start += 1;
    }
    if (start > 0) {
      rawBuffer = rawBuffer.subarray(start);
    }
    if (rawBuffer.length === 0) break;

    // Detect LSP header block (e.g. `Content-Type: ...` or `Content-Length: ...` in any order)
    const headPreview = rawBuffer.subarray(0, Math.min(rawBuffer.length, 64)).toString('latin1');
    if (/^[A-Za-z][A-Za-z0-9-]*\s*:/.test(headPreview)) {
      let sepIdx = rawBuffer.indexOf('\r\n\r\n');
      let sepLen = 4;
      if (sepIdx === -1) {
        sepIdx = rawBuffer.indexOf('\n\n');
        sepLen = 2;
      }
      if (sepIdx === -1) break;

      const headerBlock = rawBuffer.subarray(0, sepIdx).toString('latin1');
      const m = headerBlock.match(/^Content-Length:\s*(\d+)/im);
      if (!m) {
        rawBuffer = rawBuffer.subarray(sepIdx + sepLen);
        continue;
      }
      const contentLen = Number.parseInt(m[1], 10);
      const bodyStart = sepIdx + sepLen;
      if (rawBuffer.length < bodyStart + contentLen) break;

      const jsonStr = rawBuffer.subarray(bodyStart, bodyStart + contentLen).toString('utf8');
      rawBuffer = rawBuffer.subarray(bodyStart + contentLen);
      try {
        enqueueDispatch(JSON.parse(jsonStr));
      } catch {
        // ignore malformed frame body
      }
      continue;
    }

    // Otherwise parse newline-delimited JSON
    const nlIdx = rawBuffer.indexOf(0x0a);
    if (nlIdx === -1) break;
    const line = rawBuffer.subarray(0, nlIdx).toString('utf8').trim();
    rawBuffer = rawBuffer.subarray(nlIdx + 1);
    if (!line) continue;
    try {
      enqueueDispatch(JSON.parse(line));
    } catch {
      // ignore malformed line
    }
  }
});
