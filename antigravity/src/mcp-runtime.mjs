import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { appCompactLockMember, appCompactPidIsAlive, staleAppCompactLockMember } from './core.mjs';

export const COMPACT_CARD_URI = 'ui://compact-switch/compact-card.html';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';

const APP_REVISION = 'COMPACT_SWITCH_SIDECAR_REV';
const queued = '已排队，请结束本轮回复。';
const unavailable = '自动压缩暂不可用，先别结束本轮，继续干活，稍后再调';
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function readAppCompactJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
}

export function buildAppCompactManifest({ pluginRoot, nodeExec = process.execPath, revision = 'installed' }) {
  return {
    command: nodeExec,
    args: [path.join(pluginRoot, 'bin', 'app-auto-compact.mjs')],
    env: { [APP_REVISION]: revision },
    restart_policy: 'on-failure',
    display_name: 'Compact Switch App Auto Compact',
    description: 'Process the App compact requests for this plugin.',
  };
}

export function appCompactAccess(core, env, pluginRoot, nodeExec = process.execPath) {
  const configRoot = path.resolve(core.resolveHomeDir(env), '.gemini', 'config');
  const installedRoot = path.join(configRoot, 'plugins', 'compact-switch');
  const config = readAppCompactJson(path.join(configRoot, 'config.json'));
  const sidecar = config?.sidecars?.[`compact-switch/${core.APP_COMPACT_SIDECAR_ID}`];
  const plugin = config?.plugins?.['compact-switch'];
  if (plugin === false || plugin?.enabled === false || sidecar === false || sidecar?.enabled === false) {
    return { reason: 'disabled' };
  }
  if (sidecar?.enabled !== true) return { reason: 'opt_in_required' };
  const manifestPath = core.appCompactManifestPath(installedRoot);
  const manifest = readAppCompactJson(manifestPath);
  const revision = manifest?.env?.[APP_REVISION];
  const expected = buildAppCompactManifest({ pluginRoot: installedRoot, nodeExec, revision });
  try {
    const bound = samePath(fs.realpathSync(pluginRoot), fs.realpathSync(installedRoot));
    const ownFile = file => samePath(fs.realpathSync(file),
      path.join(fs.realpathSync(installedRoot), path.relative(installedRoot, file)));
    if (!bound || !ownFile(manifestPath) || !ownFile(expected.args[0]) ||
      !ownFile(path.join(installedRoot, 'plugin.json')) || typeof revision !== 'string' ||
      !isRecord(manifest) || !isDeepStrictEqual(manifest, expected)) {
      return { reason: 'installation_unverified' };
    }
  } catch {
    return { reason: 'installation_unverified' };
  }
  return { manifest, manifestPath, revision, installedRoot };
}

// Publish a nonempty lock directory atomically. Remove only the recorded owner
// on recovery, so a dead owner's lock cannot unlink a replacement generation.
export function withAppCompactLock(directory, name, run) {
  const locks = path.join(directory, '.coordination');
  fs.mkdirSync(locks, { recursive: true });
  const lock = path.join(locks, name);
  const candidate = fs.mkdtempSync(path.join(locks, 'lock-'));
  const member = appCompactLockMember();
  const deadline = Date.now() + 500;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  let own = candidate;
  let checkedMember;
  const release = (dir, entry) => {
    if (entry) fs.rmSync(path.join(dir, entry), { force: true });
    try { fs.rmdirSync(dir); } catch (err) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err;
    }
  };
  try {
    fs.writeFileSync(path.join(candidate, member), '');
    while (own === candidate) {
      try {
        fs.renameSync(candidate, lock);
        own = lock;
      } catch (err) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(err.code)) throw err;
        let members;
        try { members = fs.readdirSync(lock); } catch (readErr) {
          if (readErr.code !== 'ENOENT') throw readErr;
        }
        if (members?.length === 0) release(lock);
        if (members?.length === 1) {
          const stale = staleAppCompactLockMember(path.join(lock, members[0]), checkedMember !== members[0]);
          checkedMember = members[0];
          if (stale) release(lock, members[0]);
        }
        if (Date.now() >= deadline) throw new Error('App compact coordination busy');
        Atomics.wait(wait, 0, 0, 5);
      }
    }
    return run();
  } finally {
    release(own, member);
  }
}

export function readAppCompactHost(directory) {
  const host = readAppCompactJson(path.join(directory, 'host.json'));
  const liveShape = typeof host?.instanceId === 'string' && host.instanceId.length > 0 &&
    Number.isInteger(host.pid) && host.pid > 0 && host.pid <= 0x7fffffff;
  return host?.version === 1 && host.support === 'observed' && host.basis === 'host_handshake' &&
    Number.isFinite(Date.parse(host.observedAt)) && (liveShape || (host.pid == null && host.instanceId == null))
    ? host : undefined;
}

export function appCompactStateMatches(state, job) {
  return state.pendingCompact?.cardAction === 'app_auto_compact' &&
    state.pendingCompact.createdAtMs === job.createdAtMs && state.pendingCompact.armedAtStepIndex === job.armedAtStepIndex &&
    state.keepUpdatedAt === job.state.keepUpdatedAt && state.keep === job.state.keep;
}

const appReasonLabel = {
  disabled: '插件或执行器已禁用',
  opt_in_required: '宿主未授权执行器',
  installation_unverified: '本插件执行器安装未验证',
  native_id_missing: '缺少 App 原生会话 ID',
  permission_denied: '宿主拒绝认证或权限',
  executor_not_ready: '执行器未回执',
  superseded: '当前会话已有更新请求',
  request_not_saved: '工作单未保存',
  waiting_for_host: '正在等待宿主恢复',
  waiting_for_idle: '会话尚未空闲',
  waiting_for_transcript: '正在等待会话记录',
  waiting_for_final_response: '正在等待本轮最终回复',
  waiting_for_checkpoint: '正在查证本次压缩检查点',
  waiting_for_resume_input: '正在查证续跑消息',
  waiting_for_new_turn: '续跑消息已落盘，正在查证新一轮',
  resume_delivery_unconfirmed: '正在核对续跑投递结果',
  compact_delivery_unresolved: '宿主未确认压缩投递，正在复查',
  resume_delivery_unresolved: '宿主未确认续跑投递，正在复查，尚不能安全重发或换窗',
  resume_turn_unresolved: '续跑已写入源会话，宿主未确认回合终态，正在复查',
  source_resume_unconfirmed: '正在复查源会话的续跑终态',
  source_wake_turn_failed: '宿主报告原会话的续跑回合失败，正在等待重试',
  source_wake_not_delivered: '已确认续跑消息未送达原会话，正在等待重试',
  waiting_for_handover: '正在查证换新结果',
  user_intervened: '用户已接手',
  source_archived: '原会话已归档',
  turn_aborted: '原回合已取消',
  recovery_state_changed: '本会话的恢复内容已更新',
  paused: '本会话的恢复已暂停',
  resumed_in_place: '已确认原会话起新一轮',
  resumed_in_new_conversation: '已确认新会话接续',
  waiting_for_receipt: '正在等待调用方确认接单回执',
  receipt_expired: '接单回执超时，工作单已关闭',
  pickup_expired: '接单后执行器未在期限内拾取',
  ticket_deadline: '整张工作单已到时限',
  phase_deadline: '当前阶段已到时限',
  no_progress: '当前阶段连续核对未取得进展',
  prior_source_delivery: '旧票投递已到达此会话，当前工作单已停止',
  prior_target_unresolved: '旧票的接续会话尚未确认结束',
  resumed_by_source_wake: '已确认原会话唤醒并起新一轮',
  source_wake_exhausted: '原会话唤醒已达重试上限',
  source_resume_exhausted: '原地续跑已达重试上限',
  creation_budget_exhausted: '空会话创建已达重试上限',
  creation_scan_unavailable: '无法读取同项目会话列表',
  creation_scan_incomplete: '同项目会话分页尚未核实完整',
  creation_scan_pending: '正在扫描同项目会话标签',
  creation_unconfirmed: '未能确定空会话创建结果',
  creation_visibility_wait: '正在等待完整复查空会话',
  legacy_creation_unconfirmed: '旧票可能已创建任务会话，创建结果未确认',
  legacy_source_wake_unconfirmed: '旧票原会话唤醒结果未确认',
  legacy_target_ambiguous: '旧票有多个可能的接续会话',
  handover_deadline_exceeded: '换新阶段已到时限',
  handover_rpc_unavailable: '宿主换新接口暂不可用',
  target_selected: '已选定接续会话',
  target_not_idle: '接续会话尚未空闲',
  target_delivery_exhausted: '接续会话投递已达重试上限',
  target_delivery_unconfirmed: '接续会话投递结果未确认',
  target_empty_unconfirmed: '未能确认候选会话为空',
  target_model_mismatch: '接续会话模型不符',
  target_project_unconfirmed: '未能确认接续会话所属项目',
  target_prompt_pending: '正在核对接续会话的首条输入',
  target_retry_wait: '接续会话处于重试等待期',
  target_rpc_unavailable: '接续会话暂不可读',
  target_steps_unconfirmed: '接续会话的原生步骤未齐',
  target_tag_unconfirmed: '未能确认候选会话的工作单标签',
  target_transcript_unavailable: '接续会话记录暂不可读',
  target_turn_pending: '正在核对接续回合',
  target_archived: '接续会话已归档',
  target_cancelled: '接续回合已取消',
  target_paused: '接续会话已暂停',
  target_user_input: '用户已在接续会话接手',
  source_not_idle: '原会话尚未空闲',
  source_steps_unconfirmed: '原会话的原生步骤未齐',
  source_transcript_unavailable: '原会话记录暂不可读',
  source_title_changed: '已接续，原标题已被修改',
  source_title_pending: '已接续，正在核对原标题',
  source_title_unavailable: '已接续，原标题暂不可读',
  source_title_unconfirmed: '已接续、标题未确认',
  handover_unavailable: '自动换新模块暂不可用',
  source_model_unavailable: '宿主无法用原模型创建新会话',
  source_project_unavailable: '宿主无法在原项目创建新会话',
  source_project_unconfirmed: '正在查证新会话能否留在原项目',
  source_model_unconfirmed: '宿主未提供可用的原模型标识',
  source_model_changed: '源会话模型已变化，无法确认同模创建',
  write_unauthorized: '当前状态不允许执行自动写入',
};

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
      '写入压缩后必须原样保留的 keep 留言。默认 mode="compact" 原地压缩。Antigravity App 接单后请结束本轮，暂不可用时请继续干活。Codex App 和独立 CLI 可自动触发，FutureAide CLI 写入托管请求。mode="arm" 仅锁存，mode="handover" 在 Antigravity 创建同模接力新会话。',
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

export function createMcpRuntime(core, {
  argv = process.argv.slice(2), env = process.env, cwd = process.cwd(),
  appTiming = { warmMs: 500, coldMs: 8000, readMs: 40 },
} = {}) {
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
  const pluginRoot = path.resolve(import.meta.dirname, '..');

  function appNativeId(msg) {
    const id = msg?.params?._meta?.['antigravity.google/conversation_id'];
    return isSafeConversationId(id) && !id.endsWith('.') && id !== 'default-session' && id !== 'codex-default' &&
      !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id) ? id : undefined;
  }

  function appReply(accepted, details = {}) {
    const text = accepted ? queued : unavailable;
    return {
      content: [{ type: 'text', text }],
      structuredContent: {
        host: 'antigravity', mode: 'compact', cardAction: 'app_auto_compact',
        appStatus: accepted ? 'queued' : 'unavailable', ...details,
      },
      _meta: { ui: { resourceUri: COMPACT_CARD_URI } },
    };
  }

  const appNow = appTiming.nowMs ?? Date.now;

  function settleReceipt(key, reason) {
    const result = core.settleAppCompactReceipt({ ...key, reason, nowMs: appNow() });
    const { status, job } = result;
    if ((status === 'ok' && job.receiptConfirmedAtMs != null) ||
        (status === 'finished' && job.phase === 'completed') ||
        (status === 'not_required' && job.acceptedAtMs !== undefined)) return {};
    if (status === 'pending' && reason === undefined) return undefined;
    if (!job) return { reason: 'superseded' };
    return { reason: job.finishedAtMs !== undefined ? job.reason || job.phase : reason || 'executor_not_ready' };
  }

  async function awaitAppReceipt(key, access) {
    const directory = core.appCompactDirectory(env);
    const start = appNow();
    const deadline = start + appTiming.coldMs;
    const host = readAppCompactHost(directory);
    const warmUntil = Math.min(deadline, start + (host?.generation && appCompactPidIsAlive(host.pid) ? appTiming.warmMs : 0));
    let consideredRevival = false;
    for (;;) {
      const job = core.readAppCompactJob(key);
      if (!job) return { reason: 'superseded' };
      if (job.acceptedAtMs !== undefined || job.receiptConfirmedAtMs != null || job.finishedAtMs !== undefined) {
        const receipt = settleReceipt(key);
        if (receipt) return receipt;
      }
      const currentAccess = appCompactAccess(core, env, pluginRoot);
      if (currentAccess.reason) return settleReceipt(key, currentAccess.reason);
      const now = appNow();
      if (now >= deadline) return settleReceipt(key, job.reason === 'permission_denied' ? job.reason : 'executor_not_ready');
      if (!consideredRevival && now >= warmUntil && job.reason !== 'permission_denied') {
        consideredRevival = true;
        withAppCompactLock(directory, 'manifest', () => {
          const latest = core.readAppCompactJob(key);
          if (!latest || latest.reason === 'permission_denied' || latest.finishedAtMs !== undefined ||
            latest.acceptedAtMs !== undefined) return;
          const current = appCompactAccess(core, env, pluginRoot);
          if (current.reason || current.revision !== access.revision) return;
          const last = Number(/^(\d+)-/.exec(current.revision)?.[1]);
          if (Number.isFinite(last) && now - last < appTiming.coldMs) return;
          current.manifest.env[APP_REVISION] = `${now}-${randomUUID()}`;
          writeJsonAtomically(current.manifestPath, current.manifest);
        });
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(appTiming.readMs, deadline - now)));
    }
  }

  async function askHostToCheckPriorTarget(job, access, expectedTargetId) {
    if (access.reason) return false;
    const key = { conversationId: job.conversationId, ticket: job.ticket, env };
    const now = appNow();
    const result = core.maintainAppCompactJob({
      ...key, nowMs: now, notify: true, update: latest => {
        if (latest.opRef === job.opRef && latest.targetExecutionSettledAtMs == null) {
          return {
            targetCheckRequestedAtMs: Math.max(now, (latest.targetCheckRequestedAtMs ?? 0) + 1),
            targetCheckRequestedFor: expectedTargetId,
          };
        }
      },
    });
    const deadline = now + appTiming.coldMs;
    if (result.status !== 'ok') return result.status === 'superseded';
    for (;;) {
      const latest = core.readAppCompactJob(key);
      if (!latest || latest.targetExecutionSettledAtMs != null) return true;
      if (expectedTargetId && latest.targetCheckAnsweredAtMs >= result.job.targetCheckRequestedAtMs) return false;
      const remaining = deadline - appNow();
      if (remaining <= 0) return false;
      await new Promise(resolve => setTimeout(resolve, Math.min(appTiming.readMs, remaining)));
    }
  }

  async function requestAppCompact(conversationId, args) {
    if (!conversationId) return appReply(false, { reason: 'native_id_missing' });
    const keep = typeof args.keep === 'string' ? args.keep : '';
    if (!keep.trim()) throw new Error('keep 不能为空：请写明压缩后必须一字不改留给自己的话。');
    const continuePrompt = typeof args.continuePrompt === 'string' ? args.continuePrompt : cleanContinuePrompt();
    const directory = core.appCompactDirectory(env);
    const detail = { conversationId, keepChars: [...keep].length };
    const issue = (checkIncomingLegacyTarget = true) => withAppCompactLock(directory, `issue-${conversationId}`, () => {
      const state = loadSessionState(conversationId, env, 'antigravity');
      applyUpdates(state, args, { preserveGoal: true });
      const transcript = core.readAppCompactTranscript({ conversationId, env });
      state.autoGoal ||= transcript.firstUserRequest || undefined;
      state.peakContextTokens = Math.max(state.peakContextTokens || 0, transcript.latestContextTokens);
      const appInputStepIndex = transcript.lastExplicitInput?.stepIndex ?? -1;
      const nowMs = Math.max(appNow(), (state.pendingCompact?.createdAtMs ?? -1) + 1);
      state.keep = keep;
      state.keepUpdatedAt = new Date(nowMs).toISOString();
      state.lastStaleKeepWarnTokens = 0;
      state.pendingContinuePrompt = continuePrompt;
      state.lastRecoveryModelStepIndex = null;
      state.pendingCompact = {
        host: 'antigravity', cardAction: 'app_auto_compact', createdAtMs: nowMs, appInputStepIndex,
        armedAtStepIndex: transcript.lastStepIndex, armedAtCompactStepIndex: transcript.lastCompactStepIndex,
      };
      return core.issueAppCompactJob({
        conversationId, state, transcript, continuePrompt, env, nowMs, receiptRequired: true, checkIncomingLegacyTarget,
        beforeIssue: () => saveSessionState(conversationId, state, env, 'antigravity', nowMs),
      });
    });
    let job;
    try {
      job = issue();
      if (job.issueBlockedReason && await askHostToCheckPriorTarget(job, appCompactAccess(core, env, pluginRoot))) job = issue();
      if (job.legacyTargetCheck) {
        await askHostToCheckPriorTarget(job.legacyTargetCheck, appCompactAccess(core, env, pluginRoot), conversationId);
        job = issue(false);
      }
    } catch (err) {
      if (err instanceof TypeError || /^(?:role|board|MCP)/.test(err.message)) throw err;
      return appReply(false, { ...detail, reason: 'request_not_saved' });
    }
    if (job.issueBlockedReason) {
      const targetId = job.newConversationId || (job.executionConversationId !== conversationId ? job.executionConversationId : undefined) ||
        job.verifiedLegacyTargetId || job.createIntent?.responseId;
      const reason = job.issueBlockedReason;
      const text = `${unavailable}。旧票的接续会话${targetId ? ` ${targetId}` : ''}尚未确认结束。`;
      const reply = appReply(false, { ...detail, reason, priorPhase: job.phase, priorReason: job.reason, targetId });
      reply.content[0].text = text;
      return reply;
    }
    const key = { conversationId, ticket: job.ticket, env };
    try {
      const access = appCompactAccess(core, env, pluginRoot);
      const { reason } = access.reason ? settleReceipt(key, access.reason) : await awaitAppReceipt(key, access);
      return appReply(!reason, { ...detail, ...(reason ? { reason } : {}) });
    } catch {
      // The ticket lock decides whether the worker accepted this request before a refusal.
      const { reason } = settleReceipt(key, 'executor_not_ready');
      return appReply(!reason, { ...detail, ...(reason ? { reason } : {}) });
    }
  }

  function appStatus(conversationId) {
    const directory = core.appCompactDirectory(env);
    const host = readAppCompactHost(directory);
    const job = conversationId && core.readAppCompactJob({ conversationId, env });
    const access = appCompactAccess(core, env, pluginRoot);
    const support = host ? '已观测到宿主握手（observed）' : '尚未确认宿主支持（unconfirmed）';
    const phase = {
      pending: '待接单', waiting: '等待本轮结束', compact: '等待压缩检查点', resume: '等待续跑回执',
      handover: '等待换新接续', completed: '已接续', cancelled: '已停止', failed: '未接续',
      source_wake: '等待原会话继续',
    }[job?.phase];
    const statuses = [...new Set([job?.reason, access.reason])].filter(Boolean)
      .map(code => appReasonLabel[code] ?? '宿主结果尚未确认');
    const target = job?.newConversationId || (job?.executionConversationId !== conversationId ? job?.executionConversationId : undefined) ||
      (job?.routingPolicy !== 3 ? job?.verifiedLegacyTargetId || job?.createIntent?.responseId : undefined);
    const attempts = job && [
      ['压缩', job.compactAttempt?.count], ['原地续跑', job.resumeAttempt?.count],
      ['原会话唤醒', job.sourceWakeAttempt?.count ?? (job.createIntent?.wake ? 1 : 0)],
      ['空会话创建', job.createIntent?.attempts?.length],
      ['目标投递', job.targetAttempt?.count], ['原标题标记', job.sourceTitleAttempt?.count],
    ].filter(([, count]) => Number.isSafeInteger(count) && count > 0).map(([label, count]) => `${label} ${count} 次`);
    const checked = job?.lastCheckedAtMs ?? job?.finishedAtMs;
    return '- App 自动压缩：' + [
      support, phase, ...statuses,
      job?.phase === 'pending' && statuses.length ? unavailable : undefined,
      target && `接续会话 ${target}`,
      attempts?.length ? attempts.join('、') : job?.finishedAtMs !== undefined ? '投递 0 次' : undefined,
      Number.isFinite(checked) && `最后核对 ${new Date(checked).toISOString()}`,
    ].filter(Boolean).join(' · ');
  }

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
  function applyUpdates(state, args, { preserveGoal = false } = {}) {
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
      nextGoal = preserveGoal ? args.goal : args.goal.trim();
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

    const nativeId = appNativeId(msg);
    const singleTurnCli = isManagedSingleTurnCli(env);
    const app = clientSupportsMcpUi && !singleTurnCli;
    const appHost = app && (Boolean(nativeId) || defaultHost === 'antigravity');
    if (appHost && name === 'compact_switch_compact' && (!args.mode || args.mode === 'compact')) {
      return requestAppCompact(nativeId, args);
    }
    const { host, convId, transcript, hasRealSessionId } = resolveSessionContext(msg);
    const state = loadSessionState(convId, env, host);
    if (!state.autoGoal && transcript.firstUserRequest) state.autoGoal = transcript.firstUserRequest;
    state.peakContextTokens = Math.max(state.peakContextTokens || 0, transcript.latestContextTokens);
    const changed = applyUpdates(state, args);

    if (name === 'compact_switch_status') {
      if (changed) saveSessionState(convId, state, env, host);
      const resident = buildResidentPayload(state, env);
      const status = formatStatusReport(host, convId, state, transcript, resident) +
        (appHost ? `\n${appStatus(nativeId)}` : '');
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
    const desktop = app && host === 'antigravity';
    const hasLs = Boolean(env.ANTIGRAVITY_LS_ADDRESS?.trim() && env.ANTIGRAVITY_CSRF_TOKEN?.trim());
    const slashCommand = buildCompactSlashCommand({ host, continuePrompt: args.continuePrompt });
    let pending;

    if (mode === 'compact') {
      if (host === 'antigravity') {
        state.pendingContinuePrompt = cleanContinuePrompt(args.continuePrompt);
        state.lastRecoveryModelStepIndex = null;
      }
      pending = armPendingCompactTicket({
        host, state, transcript, continuePrompt: args.continuePrompt, env,
        cardAction: app ? 'auto_slash_compact' : undefined,
      });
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
