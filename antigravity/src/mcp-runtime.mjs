import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const COMPACT_CARD_URI = 'ui://compact-switch/compact-card.html';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

const cardResource = {
  uri: COMPACT_CARD_URI,
  mimeType: MCP_APP_MIME_TYPE,
  _meta: { ui: { prefersBorder: true } },
};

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
      '写入压缩后必须原样保留的 keep 留言，可包含职责、进展、下一步、在途事项、关键路径和提交号。默认 mode="compact" 原地压缩。Antigravity 桌面端由用户在聊天框提交 /compact，Codex App 和独立 CLI 可自动触发，FutureAide CLI 写入托管请求。mode="arm" 仅锁存，mode="handover" 在 Antigravity 创建同模接力新会话。',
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
            'compact（默认）：锁存护盾并按当前宿主的提示执行原地 /compact；arm：仅锁存防失忆护盾不主动压缩；handover：立即新建同模型干净接力会话续跑；inject_now：下一轮立即强制注入一次常驻段与原话',
        },
        continuePrompt: {
          type: 'string',
          description: '可选：mode="compact" 压缩完成后继续执行的具体提示语',
        },
        title: {
          type: 'string',
          description: 'mode="handover" 时新接力会话的标题（可选，省略则自动读取原标题按 `<基础名字> <数字>` 递增命名，如 `Foo Bar 2`）',
        },
        model: {
          type: 'string',
          description: 'mode="handover" 时新会话模型（可选，省略则自动继承当前会话真实模型，400 时回退 pro）',
        },
        cleanupOld: {
          type: 'string',
          enum: ['archive', 'delete', 'keep'],
          description:
            'mode="handover" 时新会话确认存活后对上一棒旧会话的静默处理方式：archive（默认，自动归档隐藏）、delete（直接物理删除）、keep（保留不归档）',
        },
        maxArchived: {
          type: 'number',
          description:
            'mode="handover" 时同项目同基础名下最多保留最近创建的几个已归档前任会话（默认 3，超出自动物理删除释放磁盘）',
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
      'Internal MCP App tool for consuming a single-use ticket after the turn finishes and reporting card actions.',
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

export function createMcpRuntime(core, { argv = process.argv.slice(2), env = process.env, cwd = process.cwd() } = {}) {
  const {
    PLUGIN_VERSION,
    armPendingCompactTicket,
    buildCompactSlashCommand,
    buildHandoverPrompt,
    buildResidentPayload,
    cleanContinuePrompt,
    consumePendingCompactTicket,
    detectHost,
    futureAideSessionKey,
    inspectHostTranscript,
    isFutureAideManagedCli,
    isManagedSingleTurnCli,
    isSafeConversationId,
    loadSessionState,
    normalizeHandoverCleanupOptions,
    performProactiveHandover,
    resolveFutureAideTurnSession,
    safeReadTextFile,
    saveSessionState,
    staleKeepWarning,
    writeJsonAtomically,
  } = core;
  const defaultHost = detectHost({ argv, env });
  const managed = isFutureAideManagedCli(env);

  function resolveSessionContext(msg, explicitId) {
    const fromMeta = msg?.params?._meta?.['antigravity.google/conversation_id'];
    const host = managed ? defaultHost : isSafeConversationId(fromMeta) ? 'antigravity' : defaultHost;
    const turn = managed ? resolveFutureAideTurnSession(env, host) : {};
    const fallback = managed ? futureAideSessionKey(env) : host === 'codex' ? 'codex-default' : 'default-session';
    const nativeId = host === 'codex' ? env.CODEX_THREAD_ID : env.ANTIGRAVITY_CONVERSATION_ID;
    const requestedId = managed
      ? turn.sessionId
      : [explicitId, fromMeta, nativeId?.trim()].find(isSafeConversationId);
    const transcript = inspectHostTranscript({ host, conversationId: requestedId, cwd: turn.workspace || cwd, env });
    const convId = requestedId || transcript.threadId || fallback;
    if (!convId) throw new Error('缺少受管子代理的 ID 和轮次目录，无法隔离会话状态。');
    return { host, convId, transcript, hasRealSessionId: convId !== fallback };
  }

  function writeManagedRequest(host, convId, pending, args, keepChars) {
    const directory = env.FUTUREAIDE_TURN_DIR?.trim();
    if (!directory) return false;
    try {
      writeJsonAtomically(path.join(directory, 'compact-switch-request.json'), {
        version: 1,
        host,
        target: env.FUTUREAIDE_MANAGED_TARGET || null,
        agentId: env.FUTUREAIDE_PARENT_AGENT_ID || null,
        taskId: env.FUTUREAIDE_TASK_ID || env.FUTUREAIDE_PARENT_TASK_ID || null,
        runId: env.FUTUREAIDE_RUN_ID || env.FUTUREAIDE_PARENT_REQUEST_ID || null,
        sessionId: convId,
        ticket: pending.ticket,
        slashCommand: pending.slashCommand,
        continuePrompt: args.continuePrompt || null,
        keepChars,
        requestedAt: new Date().toISOString(),
      });
      return true;
    } catch {
      return false;
    }
  }

  function listResources() {
    return { resources: [{
      ...cardResource,
      name: 'Compact Switch Card',
      description: 'Inline MCP App card for compaction and same-model handover.',
    }] };
  }

  function readResource(uri, cardPath) {
    if (typeof uri !== 'string' || uri.split('?')[0] !== COMPACT_CARD_URI) {
      throw Object.assign(new Error(`Unknown resource URI: ${uri}`), { code: -32602 });
    }
    const read = safeReadTextFile(cardPath);
    if (!read.ok) throw new Error(`Failed to read UI resource (${cardPath}): ${read.error}`);
    return { contents: [{ ...cardResource, uri, text: read.text }] };
  }

  function spawnDetachedCliAutoCompact({ host, convId, ticket }) {
    if (env.COMPACT_SWITCH_DISABLE_CLI_DAEMON === '1') {
      return { spawned: false, reason: 'disabled_by_env' };
    }
    try {
      const daemonScript = path.resolve(import.meta.dirname, '..', 'bin', 'cli-auto-compact.mjs');
      const targetCwd = cwd;
      const child = spawn(
        process.execPath,
        [daemonScript, '--host', host, '--id', convId, '--ticket', ticket, '--cwd', targetCwd],
        {
          // Keep the daemon's cwd outside the project so Windows can release the worktree.
          cwd: path.dirname(daemonScript),
          env,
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
      const candidate = path.resolve(cwd, b);
      let existsAsFile;
      try {
        existsAsFile = fs.statSync(candidate).isFile();
      } catch {
        existsAsFile = false;
      }
      if (!existsAsFile) {
        throw new Error(
          `MCP 子进程工作目录未必是项目根目录，相对路径 "${b}" 在当前目录（${cwd}）下不存在；请传入 board 的完整绝对路径。`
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
    if (nextRole !== undefined && state.role !== nextRole) {
      state.role = nextRole;
      changed = true;
    }
    if (nextBoard !== undefined && state.board !== nextBoard) {
      state.board = nextBoard;
      changed = true;
    }
    if (nextGoal !== undefined && state.goal !== nextGoal) {
      state.goal = nextGoal;
      changed = true;
    }
    if (nextPaused !== undefined && state.paused !== nextPaused) {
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

    const stale = staleKeepWarning(state, transcript.latestContextTokens, env);
    const lines = [
      `压缩开关（${hostTitle} v${PLUGIN_VERSION}）｜会话：${convId}${transcript.model ? `｜模型：${transcript.model}` : ''}`,
      `- 当前上下文用量：${ctxStr}`,
      ...(stale ? [stale] : []),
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

  async function handleToolCall(name, args = {}, msg, { clientSupportsMcpUi = false } = {}) {
    if (name === 'compact_switch_consume_ticket') {
      const { host, convId } = resolveSessionContext(msg, args.conversationId);
      const result = consumePendingCompactTicket({
        host,
        conversationId: convId,
        ticket: typeof args.ticket === 'string' ? args.ticket : '',
        action: args.action === 'report' ? 'report' : 'poll_and_consume',
        force: Boolean(args.force),
        reportStatus: typeof args.reportStatus === 'string' ? args.reportStatus : undefined,
        detail: typeof args.detail === 'string' ? args.detail : undefined,
        cwd,
        env,
      });
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    }

    if (name !== 'compact_switch_status' && name !== 'compact_switch_compact') {
      throw new Error(`Unknown tool: ${name}`);
    }

    const { host, convId, transcript, hasRealSessionId } = resolveSessionContext(msg);
    const state = loadSessionState(convId, env, host);
    if (!state.autoGoal && transcript.firstUserRequest) state.autoGoal = transcript.firstUserRequest;
    state.peakContextTokens = Math.max(state.peakContextTokens || 0, transcript.latestContextTokens);
    const changed = applyUpdates(state, args);

    if (name === 'compact_switch_status') {
      if (changed) saveSessionState(convId, state, env, host);
      const resident = buildResidentPayload(state, env);
      const status = formatStatusReport(host, convId, state, transcript, resident);
      const body = resident.text || '（当前会话尚未锁存总目标、keep 自留原话或角色/看板常驻项。）';
      return { content: [{ type: 'text', text: args.restore === true ? `${status}\n\n${body}` : status }] };
    }

    const keep = typeof args.keep === 'string' ? args.keep : '';
    if (!keep.trim()) throw new Error('keep 不能为空：请写明压缩后必须一字不改留给自己的话。');
    const mode = args.mode || 'compact';
    const handoverCleanup =
      mode === 'handover'
        ? normalizeHandoverCleanupOptions({ cleanupOld: args.cleanupOld, maxArchived: args.maxArchived })
        : undefined;
    const now = new Date().toISOString();
    state.keep = keep;
    state.keepUpdatedAt = now;
    state.lastStaleKeepWarnTokens = 0;
    if (handoverCleanup) {
      state.pendingHandoverOptions = handoverCleanup;
    }

    const keepChars = [...keep].length;
    const app = clientSupportsMcpUi && !isManagedSingleTurnCli(env);
    const desktop = app && host === 'antigravity';
    const hasLs = Boolean(env.ANTIGRAVITY_LS_ADDRESS?.trim() && env.ANTIGRAVITY_CSRF_TOKEN?.trim());
    const slashCommand = buildCompactSlashCommand({ host, continuePrompt: args.continuePrompt });
    let pending;

    if (mode === 'compact') {
      if (host === 'antigravity') {
        state.pendingContinuePrompt = cleanContinuePrompt(args.continuePrompt);
        state.lastRecoveryModelStepIndex = null;
      }
      if (desktop) {
        pending = {
          host,
          cardAction: 'manual_compact_copy',
          slashCommand: '/compact',
          createdAtMs: Date.parse(now),
          armedAtCompactStepIndex: transcript.lastCompactStepIndex,
        };
        state.pendingCompact = pending;
      } else {
        pending = armPendingCompactTicket({
          host, state, transcript, continuePrompt: args.continuePrompt, env,
          cardAction: app ? 'auto_slash_compact' : undefined,
        });
      }
    } else if (mode === 'handover' && desktop && !hasLs) {
      pending = armPendingCompactTicket({ host, state, transcript, cardAction: 'auto_handover_new', env });
    } else {
      if (mode === 'inject_now') state.armImmediateInject = true;
      if (state.pendingCompact && !state.pendingCompact.consumedAt) state.pendingCompact.consumedAt = now;
    }

    saveSessionState(convId, state, env, host);
    const resident = buildResidentPayload(state, env);
    const result = {
      mode,
      host,
      conversationId: convId,
      slashCommand: pending?.slashCommand || slashCommand,
      handoverPrompt: buildHandoverPrompt({ conversationId: convId, state, env }),
      keepChars,
      residentChars: resident.totalChars,
      contextTokens: transcript.latestContextTokens,
      model: transcript.model || null,
      role: state.role || null,
      hasBoard: Boolean(state.board),
      ...(pending?.cardAction ? { cardAction: pending.cardAction } : {}),
      ...(pending?.ticket ? {
        ticket: pending.ticket,
        ticketExpiresAtMs: pending.expiresAtMs,
        ticketTtlMs: pending.expiresAtMs - pending.createdAtMs,
      } : {}),
    };
    const reply = (...lines) => ({
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: result,
      _meta: { ui: { resourceUri: COMPACT_CARD_URI } },
    });
    const saved = `已锁存压缩防失忆留言（${host} · ${mode} · 恢复包 ${resident.totalChars.toLocaleString('en-US')} 字）。`;

    if (mode === 'handover') {
      result.newConversationId = null;
      result.cleanupOld = handoverCleanup.cleanupOld;
      result.maxArchived = handoverCleanup.maxArchived;
      if (host === 'codex') {
        return reply(saved, 'Codex 会话可用默认 mode: "compact" 原地压缩，压完调 compact_switch_status({ restore: true })。');
      }
      if (pending) {
        return reply(saved, '请结束本轮回复。卡片检测到本轮回复完成后会消费单次票据并创建接力新窗。');
      }
      if (hasLs) {
        try {
          const res = await performProactiveHandover({
            conversationId: convId,
            state,
            transcript,
            title: args.title,
            model: args.model,
            cleanupOld: handoverCleanup.cleanupOld,
            maxArchived: handoverCleanup.maxArchived,
            env,
          });
          result.newConversationId = res.newConversationId || null;
          result.model = res.model || null;
          result.title = res.title || null;
          return reply(saved, `已创建同模接力会话（${res.newConversationId ?? '已创建'}，模型 ${res.model ?? 'pro'}）。`);
        } catch (err) {
          return reply(saved, `直接创建接力会话失败（${err.message}）。可运行 compact-switch handover 重试。`);
        }
      }
      return reply(saved, '当前进程缺少 Antigravity 桌面 LS 环境。可在桌面会话内运行 compact-switch handover。');
    }

    if (mode === 'compact') {
      result.cliDaemonSpawned = false;
      if (desktop) {
        result.copyText = '/compact';
        return reply(saved,
          'Antigravity 桌面端的 ui/message 会绕过聊天框的斜杠命令拦截器，宿主当前未提供插件原地压缩接口。',
          '请用一句话提示用户在聊天输入框输入 /compact 回车，或点卡片「复制 /compact」粘贴回车。压完首轮 PreInvocation 会自动原样注回总目标、keep、压后续跑指令及已配置的角色卡和看板顶。',
          '需要新窗接力时，可显式使用 mode: "handover" 或 compact-switch handover。');
      }
      if (managed) {
        result.managedRequestWritten = writeManagedRequest(host, convId, pending, args, keepChars);
        const request = result.managedRequestWritten ? '已写入 compact-switch-request.json。' : '托管请求未写入轮次目录。';
        return reply(saved, `受管子代理状态已按专属会话键 ${convId} 独立锁盘。${request} 请在当前单轮进程笼内正常汇报，压后可调用 compact_switch_status({ restore: true })。`);
      }
      const restore = '压完后可调用 compact_switch_status({ restore: true }) 原样取回全部留言。';
      if (isManagedSingleTurnCli(env)) {
        return reply(saved, `当前为单回合受管 CLI（COMPACT_SWITCH_MANAGED_CLI）。${restore}`);
      }
      if (app) {
        return reply(saved, '单次票据已签发。请结束本轮回复，卡片会自动下发 /compact。', restore);
      }
      if (hasRealSessionId) {
        const daemon = spawnDetachedCliAutoCompact({ host, convId, ticket: pending.ticket });
        result.cliDaemonSpawned = daemon.spawned;
        if (daemon.spawned) {
          return reply(saved, 'CLI 后台守护已启动。请结束本轮回复，守护将在空闲后执行 /compact。', restore);
        }
        return reply(saved, `后台守护未启动（${daemon.error || daemon.reason}）。可直接执行 /compact。`, restore);
      }
      return reply(saved, '缺少活跃会话 ID。可直接执行 /compact。', restore);
    }

    return reply(saved, mode === 'inject_now'
      ? '下一次 Antigravity PreInvocation 将注入常驻项与原话。'
      : '压缩后可调用 compact_switch_status({ restore: true }) 原样取回全部留言。');
  }

  return { version: PLUGIN_VERSION, cardUri: COMPACT_CARD_URI, tools: TOOLS, handleToolCall, listResources, readResource };
}
