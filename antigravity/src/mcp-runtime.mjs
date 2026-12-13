import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { appCompactLockMember, appCompactPidIsAlive, staleAppCompactLockMember } from './core.mjs';

export const COMPACT_CARD_URI = 'ui://compact-switch/compact-card.html';
export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
export const COMPACT_CARD_RESULT_META = 'compact-switch/card-result';

const APP_REVISION = 'COMPACT_SWITCH_SIDECAR_REV';
const APP_REVIVE_INTERVAL_MS = 8000;
const APP_OWNER_CHECK_MS = 2000;
const appRevivalDue = (access, now) => access.staleRevision || !Number.isFinite(access.revivedAtMs) ||
  now - access.revivedAtMs >= APP_REVIVE_INTERVAL_MS;
const queued = '停止后自动压缩续跑';
const unavailable = '暂不可用，继续工作稍后再试';
const saved = '已保存';
const unsaved = '未保存';
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function readAppCompactJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
}

export function appRuntimeDigest(root) {
  const hash = createHash('sha256');
  try {
    for (const file of ['bin/app-auto-compact.mjs', 'src/app-handover.mjs', 'src/core.mjs', 'src/mcp-runtime.mjs']) {
      const bytes = fs.readFileSync(path.join(root, file));
      hash.update(file).update(Buffer.from([0])).update(String(bytes.length), 'ascii').update(Buffer.from([0])).update(bytes);
    }
    return hash.digest('hex');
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

export function inspectAppCompactRegistration({ manifest, plugin, runtimeRoot, nodeExec }) {
  if (plugin?.name !== 'compact-switch' || typeof plugin.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(plugin.version) ||
      !isRecord(manifest) || typeof manifest.command !== 'string' || !path.isAbsolute(manifest.command)) return;
  const revision = manifest.env?.[APP_REVISION];
  if (typeof revision !== 'string') return;
  const cold = /^(\d+)-(\d+\.\d+\.\d+-[a-f0-9]{64})-([\w-]+)$/.exec(revision);
  if (!cold && !/^\d+\.\d+\.\d+-[a-f0-9]{64}$/.test(revision)) return;
  const expected = buildAppCompactManifest({ pluginRoot: runtimeRoot, nodeExec: manifest.command, revision });
  if (!isDeepStrictEqual(manifest, expected)) return;
  try {
    if (!fs.statSync(manifest.command).isFile() ||
        (nodeExec && !samePath(fs.realpathSync(manifest.command), fs.realpathSync(nodeExec)))) return;
  } catch {
    return;
  }
  return { revision, deployment: cold?.[2] ?? revision, revivedAtMs: cold ? Number(cold[1]) : undefined };
}

// Every host loads the runtime from one host-neutral folder; Antigravity's plugin folder only holds
// the manifests that point at it.
export function compactSwitchRoots(home) {
  return {
    runtimeRoot: path.resolve(home, '.agents', 'compact-switch', 'plugin'),
    antigravityRoot: path.resolve(home, '.gemini', 'config', 'plugins', 'compact-switch'),
  };
}

export function appCompactAccess(core, env, pluginRoot, nodeExec = process.execPath) {
  const home = core.resolveHomeDir(env);
  const configRoot = path.resolve(home, '.gemini', 'config');
  const { runtimeRoot, antigravityRoot: installedRoot } = compactSwitchRoots(home);
  const config = readAppCompactJson(path.join(configRoot, 'config.json'));
  const sidecar = config?.sidecars?.[`compact-switch/${core.APP_COMPACT_SIDECAR_ID}`];
  const plugin = config?.plugins?.['compact-switch'];
  if (plugin === false || plugin?.enabled === false || sidecar === false || sidecar?.enabled === false) {
    return { reason: 'disabled' };
  }
  if (sidecar?.enabled !== true) return { reason: 'opt_in_required' };
  const manifestPath = core.appCompactManifestPath(installedRoot);
  const pluginPath = path.join(installedRoot, 'plugin.json');
  const manifest = readAppCompactJson(manifestPath);
  const registration = readAppCompactJson(pluginPath);
  const verified = inspectAppCompactRegistration({ manifest, plugin: registration, runtimeRoot, nodeExec });
  const version = core.PLUGIN_VERSION;
  if (!verified) return { reason: 'installation_unverified' };
  try {
    const bound = samePath(fs.realpathSync(pluginRoot), fs.realpathSync(runtimeRoot));
    const ownFile = (root, file) => samePath(fs.realpathSync(file),
      path.join(fs.realpathSync(root), path.relative(root, file)));
    if (!bound || !ownFile(installedRoot, manifestPath) || !ownFile(runtimeRoot, manifest.args[0]) ||
        !ownFile(installedRoot, pluginPath)) {
      return { reason: 'installation_unverified' };
    }
  } catch {
    return { reason: 'installation_unverified' };
  }
  const runtimeDigest = appRuntimeDigest(runtimeRoot);
  if (!runtimeDigest) return { reason: 'installation_unverified' };
  const installed = `${version}-${runtimeDigest}`;
  const { revision, deployment, revivedAtMs } = verified;
  return { manifest, manifestPath, revision, installedRoot, runtimeDigest, installed, revivedAtMs, staleRevision: deployment !== installed };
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

function sameAppInstance(left, right) {
  return left && right && left.instanceId === right.instanceId && left.pid === right.pid && left.generation === right.generation;
}

function appOwnerVerifier(core) {
  const checks = new Map();
  return host => {
    if (!appCompactPidIsAlive(host?.pid)) {
      if (host?.pid) checks.delete(host.pid);
      return false;
    }
    const cached = checks.get(host.pid);
    if (host.generation && cached?.generation === host.generation && performance.now() - cached.checkedAt < APP_OWNER_CHECK_MS) {
      return cached.current;
    }
    const current = core.appCompactOwnerIsCurrent(host, Date.parse(host.observedAt));
    if (host.generation) checks.set(host.pid, { generation: host.generation, current, checkedAt: performance.now() });
    return current;
  };
}

export function appCompactStateMatches(state, job) {
  return state.pendingCompact?.cardAction === 'app_auto_compact' &&
    state.pendingCompact.createdAtMs === job.createdAtMs && state.pendingCompact.armedAtStepIndex === job.armedAtStepIndex &&
    !state.paused && (job.frozenAtMs !== undefined || typeof state.keep === 'string' || state.keep === undefined);
}

export async function spawnDetachedCliAutoCompact({ host, convId, ticket, cwd, env, transcriptPath }) {
  if (env.COMPACT_SWITCH_DISABLE_CLI_DAEMON === '1') return false;
  try {
    const daemon = path.resolve(import.meta.dirname, '..', 'bin', 'cli-auto-compact.mjs');
    const child = spawn(process.execPath, [daemon, '--host', host, '--id', convId, '--ticket', ticket, '--cwd', cwd,
      ...(transcriptPath ? ['--transcript', transcriptPath] : [])], {
      cwd: path.dirname(daemon), env, detached: true, stdio: 'ignore', windowsHide: true,
    });
    return await new Promise(resolve => {
      child.once('error', () => resolve(false));
      child.once('spawn', () => { child.unref(); resolve(true); });
    });
  } catch { return false; }
}

const cardResource = {
  uri: COMPACT_CARD_URI,
  mimeType: MCP_APP_MIME_TYPE,
  _meta: { ui: { prefersBorder: true } },
};

const roleSchema = {
  type: 'string',
  description: '角色名，中英文均可，可选；省略保留已存，空串清除',
};
const docsSchema = {
  type: 'array',
  items: { type: 'string' },
  description: '追加文档或地图，每项写「用途: 路径」。同路径更新用途，[] 清空。',
};
const replaceDocsSchema = { ...docsSchema, description: '换阶段列全有效入口（含沿用项），每项写「用途: 路径」。与 docs 互斥，[] 清空。' };
const goalSchema = {
  type: 'string',
  description: '一句话核心目标，可选；省略保留已存，空串清除',
};
const keepSchema = {
  type: 'string',
  description: '整段替换，省略保留，空串清除。简记用户决定、版本、回执键、待答 ID 和下一步，路径标用途，勿抄正文',
};
const MODEL_TOOLS = [
  {
    name: 'compact_switch_status',
    description: '首次使用先存极简三要素（role/docs/goal），可分批补充或跳过，也可取回已保存内容',
    inputSchema: {
      type: 'object',
      properties: {
        role: roleSchema,
        docs: docsSchema,
        replaceDocs: replaceDocsSchema,
        goal: goalSchema,
        keep: keepSchema,
        restore: {
          type: 'boolean',
          description: '取回已保存内容',
        },
      },
    },
  },
  {
    name: 'compact_switch_compact',
    description: '可选更新角色、文档路径、目标或极简补充，并自动压缩续跑',
    inputSchema: {
      type: 'object',
      properties: {
        role: roleSchema,
        docs: docsSchema,
        replaceDocs: replaceDocsSchema,
        goal: goalSchema,
        keep: keepSchema,
      },
    },
    _meta: {
      ui: {
        resourceUri: COMPACT_CARD_URI,
        visibility: ['model', 'app'],
      },
    },
  },
];

const APP_TICKET_TOOL = {
  name: 'compact_switch_consume_ticket',
  description: '卡片票据操作',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['poll_and_consume', 'report', 'poll_app_job'],
      },
      ticket: { type: 'string' },
      conversationId: { type: 'string' },
      reportStatus: { type: 'string' },
      detail: { type: 'string' },
      force: { type: 'boolean' },
    },
    required: ['action', 'ticket'],
  },
  _meta: {
    ui: {
      visibility: ['app'],
    },
  },
};

export function createMcpRuntime(core, {
  argv = process.argv.slice(2), env = process.env, cwd = process.cwd(),
  appTiming = { coldMs: APP_REVIVE_INTERVAL_MS, readMs: 40 },
} = {}) {
  const {
    PLUGIN_VERSION,
    armPendingCompactTicket,
    buildCompactSlashCommand,
    buildHandoverPrompt,
    buildResidentPayload,
    buildWorkspaceRecovery,
    cleanContinuePrompt,
    consumePendingCompactTicket,
    detectHost,
    futureAideSessionKey,
    futureAideTaskId,
    highContextWarning,
    inspectHostTranscript,
    isFutureAideManagedCli,
    isManagedSingleTurnCli,
    isSafeConversationId,
    loadSessionState,
    normalizeHandoverCleanupOptions,
    performProactiveHandover,
    resolveClaudeCallerSession,
    resolveFutureAideTurnSession,
    resolveSessionBoard,
    resolveSessionRole,
    safeReadTextFile,
    saveSessionState,
    writeJsonAtomically,
  } = core;
  const defaultHost = detectHost({ argv, env });
  const managed = isFutureAideManagedCli(env);
  const singleTurnCli = isManagedSingleTurnCli(env);
  const tools = defaultHost === 'claude' ? MODEL_TOOLS.map(({ _meta, ...tool }) => tool) : MODEL_TOOLS;
  const pluginRoot = path.resolve(import.meta.dirname, '..');

  function appNativeId(msg) {
    const id = msg?.params?._meta?.['antigravity.google/conversation_id'];
    return isSafeConversationId(id) && !id.endsWith('.') && id !== 'default-session' && id !== 'codex-default' &&
      !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id) ? id : undefined;
  }

  function appReply(accepted, details = {}, cardKey) {
    const reasonCode = details.reason;
    const reasonText = !accepted && core.appCompactReasonText(reasonCode, true);
    const refusal = { reasonCode, reasonText };
    const text = accepted ? queued : `${unavailable}（${reasonText}）`;
    return {
      content: [{ type: 'text', text }],
      structuredContent: {
        host: 'antigravity', mode: 'compact', cardAction: 'app_auto_compact',
        appStatus: accepted ? 'queued' : 'unavailable', ...details, ...(!accepted && refusal),
      },
      ...((!accepted || cardKey) && { _meta: { [COMPACT_CARD_RESULT_META]: {
        cardAction: 'app_auto_compact', ...(accepted ? { appStatus: 'queued', ...cardKey } : { appStatus: 'unavailable', ...refusal }),
      } } }),
    };
  }

  const appNow = appTiming.nowMs ?? Date.now;

  function hostMatches(host, access) {
    return host?.pid && host.generation && !access.reason && host.pluginVersion === PLUGIN_VERSION &&
      host.runtimeDigest === access.runtimeDigest;
  }

  function appAdmission(directory, access) {
    const host = readAppCompactHost(directory);
    const reloadPath = path.join(directory, '.coordination', 'manifest-reload.json');
    const reload = readAppCompactJson(reloadPath);
    const previousHost = reload?.deployment === access.installed ? reload?.host : undefined;
    const ready = !access.staleRevision && hostMatches(host, access) && appCompactPidIsAlive(host.pid) &&
      previousHost?.instanceId !== host.instanceId;
    return { host, ready, reloadPath, previousHost };
  }

  function unavailableAppHost(host, previousHost, ownerIsCurrent) {
    return [host, previousHost].some(candidate => ownerIsCurrent(candidate) !== false)
      ? 'executor_upgrade_pending' : 'executor_not_ready';
  }

  function withAppIssueHost(directory, { deadline, automatic, waitedForHost, ownerIsCurrent }, issue) {
    const sampled = appAdmission(directory, appCompactAccess(core, env, pluginRoot));
    const verified = sampled.ready && appNow() < deadline && ownerIsCurrent(sampled.host) === true;
    const result = withAppCompactLock(directory, 'manifest', () => withAppCompactLock(directory, 'host', () => {
      const access = appCompactAccess(core, env, pluginRoot);
      if (access.reason) return { refusal: access.reason };
      const { host, ready, reloadPath, previousHost } = appAdmission(directory, access);
      const now = appNow();
      const sameHost = ready && sameAppInstance(host, sampled.host) && host.pluginVersion === sampled.host.pluginVersion &&
        host.runtimeDigest === sampled.host.runtimeDigest;
      // An already available executor has its full receipt window after the identity check.
      if (sameHost && verified && (!waitedForHost || now < deadline)) return issue(host);
      if (now >= deadline) return { unavailable: { host, ready, previousHost } };
      if (automatic) return {};
      if (ready && !sameHost) return { waitForHost: true };
      if (appRevivalDue(access, now)) {
        const revision = `${Math.trunc(now)}-${access.installed}-${randomUUID()}`;
        // Exclude the pre-reload instance across callers and revisions of the same deployment.
        writeJsonAtomically(reloadPath, { deployment: access.installed, host: host?.instanceId ? host : previousHost });
        access.manifest.env[APP_REVISION] = revision;
        writeJsonAtomically(access.manifestPath, access.manifest);
      }
      return { waitForHost: true };
    }));
    if (!result.unavailable) return result;
    const { host, ready, previousHost } = result.unavailable;
    return { refusal: ready ? 'executor_not_ready' : unavailableAppHost(host, previousHost, ownerIsCurrent) };
  }

  async function waitForAppHost(directory, deadline) {
    while (appNow() < deadline) {
      await new Promise(resolve => setTimeout(resolve, Math.min(appTiming.readMs, deadline - appNow())));
      const access = appCompactAccess(core, env, pluginRoot);
      if (access.reason || appRevivalDue(access, appNow()) || appAdmission(directory, access).ready) return;
    }
  }

  function settleAdmittedReceipt(key, { reason, acceptUntilMs, requiredHost, deny = false, now = appNow }, ownerIsCurrent) {
    return core.withSessionRoute(key.conversationId, env, 'antigravity', () => {
      const admission = () => appAdmission(core.appCompactDirectory(env), appCompactAccess(core, env, pluginRoot));
      const { host, ready } = admission();
      const job = core.readAppCompactJob(key);
      const needsProof = job?.receiptRequired && job.receiptConfirmedAtMs == null && job.finishedAtMs == null &&
        job.acceptedAtMs <= acceptUntilMs && job.acceptedInstanceId === host?.instanceId && sameAppInstance(host, job.owner);
      const verified = !deny && ready && needsProof && (!requiredHost || sameAppInstance(host, requiredHost)) &&
        ownerIsCurrent(host) === true;
      const latest = verified && admission();
      // The journal must match the exact verified instance as well as the current handshake.
      return core.settleAppCompactReceipt({ ...key, reason, now, acceptUntilMs,
        ownerInstanceId: host?.instanceId, expectedOwner: host, deny: !latest?.ready || !sameAppInstance(host, latest.host) });
    });
  }

  function settleReceipt(key, reason, acceptUntilMs, ownerIsCurrent) {
    const result = settleAdmittedReceipt(key, { reason, acceptUntilMs }, ownerIsCurrent);
    const { status, job } = result;
    if ((status === 'ok' && job.receiptConfirmedAtMs != null) ||
        (status === 'finished' && job.phase === 'completed') ||
        (status === 'not_required' && job.acceptedAtMs !== undefined)) return {};
    if (status === 'pending' && reason === undefined) return undefined;
    if (!job) return { reason: 'superseded' };
    return { reason: job.finishedAtMs !== undefined ? job.reason || job.phase : reason || 'executor_not_ready' };
  }

  async function awaitAppReceipt(key, deadline, ownerIsCurrent) {
    const directory = core.appCompactDirectory(env);
    for (;;) {
      const job = core.readAppCompactJob(key);
      if (!job) return { reason: 'superseded' };
      const access = appCompactAccess(core, env, pluginRoot);
      if (access.reason) return settleReceipt(key, access.reason, deadline, ownerIsCurrent);
      const now = appNow();
      if (now >= deadline) {
        const { host, ready, previousHost } = appAdmission(directory, access);
        const reason = job.reason === 'permission_denied' ? job.reason : ready ? 'executor_not_ready' :
          unavailableAppHost(host, previousHost, ownerIsCurrent);
        return settleReceipt(key, reason, deadline, ownerIsCurrent);
      }
      if (job.acceptedAtMs !== undefined || job.receiptConfirmedAtMs != null || job.finishedAtMs !== undefined) {
        const receipt = settleReceipt(key, undefined, deadline, ownerIsCurrent);
        if (receipt) return receipt;
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(appTiming.readMs, deadline - now)));
    }
  }

  async function askHostToCheckPriorTarget(job, access) {
    if (access.reason) return false;
    const key = { conversationId: job.conversationId, ticket: job.ticket, env };
    const now = appNow();
    const result = core.maintainAppCompactJob({
      ...key, nowMs: now, notify: true, update: latest => {
        if (latest.targetExecutionSettledAtMs == null) {
          return { targetCheckRequestedAtMs: Math.max(now, (latest.targetCheckRequestedAtMs ?? 0) + 1) };
        }
      },
    });
    const deadline = now + appTiming.coldMs;
    if (result.status !== 'ok') return result.status === 'superseded';
    for (;;) {
      const latest = core.readAppCompactJob(key);
      if (!latest || latest.targetExecutionSettledAtMs != null) return true;
      const remaining = deadline - appNow();
      if (remaining <= 0) return false;
      await new Promise(resolve => setTimeout(resolve, Math.min(appTiming.readMs, remaining)));
    }
  }

  async function requestAppCompact(conversationId, args, automatic, existingOnly = false) {
    if (!conversationId) return appReply(false, { reason: 'native_id_missing' });
    const requestedContinue = typeof args.continuePrompt === 'string' && args.continuePrompt.trim() ? args.continuePrompt : undefined;
    const continuePrompt = requestedContinue;
    const directory = core.appCompactDirectory(env);
    const ownerIsCurrent = appOwnerVerifier(core);
    let deadline = appNow() + appTiming.coldMs;
    let waitedForHost = false;
    const automaticTurnKey = automatic && `${automatic.endpoint}:${automatic.turn}`;
    let autoHost;
    let replacedForRequest = false;
    const issue = () => core.withSessionRoute(conversationId, env, 'antigravity', () => {
      const state = loadSessionState(conversationId, env, 'antigravity');
      if (automatic && (state.paused || state.lastAutomaticCompactTurn === automaticTurnKey)) return;
      let active = core.readAppCompactJob({ conversationId, env });
      if (automatic) {
        if (active?.automaticTurn === automatic.turn &&
            active.sourceInputStepIndex === automatic.transcript.lastExplicitInput?.stepIndex) return;
        const address = env.ANTIGRAVITY_LS_ADDRESS?.trim();
        if (address) {
          try { core.parseLoopbackLsAddress(address); } catch { return {}; }
        }
        const { host, ready } = appAdmission(directory, appCompactAccess(core, env, pluginRoot));
        if (!ready) return {};
        autoHost = host;
      }
      const changed = applyUpdates(state, args);
      const keep = typeof args.keep === 'string' ? args.keep : state.keep;
      const hasPayload = Boolean(automatic || core.hasSavedMemory({ ...state, ...(typeof keep === 'string' ? { keep } : {}) }, env));
      const transcript = core.readAppCompactTranscript({ conversationId, env });
      if (automatic) {
        const input = transcript.lastExplicitInput;
        if (!transcript.complete || !input || input.stepIndex !== automatic.transcript.lastExplicitInput?.stepIndex ||
            (input.turnId ?? `step:${input.stepIndex}`) !== automatic.turn ||
            !core.automaticAgyWatermark(transcript, env)) return {};
      }
      if (active?.finishedAtMs == null && (active?.resumeAttempt || active?.sourceWakeAttempt || active?.deliveryIssued?.resume)) {
        active = core.retireAdvancedAppSource({ conversationId, ticket: active.ticket, transcript, env, nowMs: appNow() });
      }
      const replaced = active && core.cancelUnsentAppCompact({ conversationId, ticket: active.ticket, transcript, env, nowMs: appNow() });
      if (replaced) {
        replacedForRequest = true;
        active = core.readAppCompactJob({ conversationId, env });
      }
      if ((!active || active.finishedAtMs !== undefined) &&
          (core.reusableCompactTicket(state, transcript, env) || core.hasDispatchedCompact(state, transcript, env))) return {};
      const checkedAtMs = appNow();
      if (active && active.finishedAtMs === undefined &&
          (!core.appCompactLifecycleReason(active, checkedAtMs, {}) || core.appHealthySampleIsFresh(active, checkedAtMs))) {
        if (automatic && (active.automaticTurn && active.automaticTurn !== automatic.turn ||
          state.pendingCompact?.appInputStepIndex !== transcript.lastExplicitInput?.stepIndex)) return {};
        if (typeof args.keep === 'string') {
          state.keep = args.keep;
          state.keepUpdatedAt = new Date(appNow()).toISOString();
          state.initPrompted = true;
        }
        if (changed || typeof args.keep === 'string') saveSessionState(conversationId, state, env, 'antigravity');
        const job = core.readAppCompactJob({ conversationId, env });
        return { job, keepChars: [...(job.state.keep ?? '')].length };
      }
      if ((existingOnly && !replacedForRequest) || !hasPayload) return {};
      const remember = () => {
        state.peakContextTokens = Math.max(state.peakContextTokens || 0, transcript.latestContextTokens);
        const nowMs = Math.max(appNow(), (state.pendingCompact?.createdAtMs ?? -1) + 1);
        state.keep = typeof keep === 'string' ? keep : '';
        state.keepUpdatedAt = new Date(nowMs).toISOString();
        state.initPrompted = true;
        state.pendingContinuePrompt = requestedContinue;
        state.lastRecoveryModelStepIndex = null;
        return nowMs;
      };
      const issued = withAppIssueHost(directory, { deadline, automatic, waitedForHost, ownerIsCurrent }, host => {
        if (automatic) autoHost = host;
        if (!waitedForHost) deadline = appNow() + appTiming.coldMs;
        const nowMs = remember();
        const appInputStepIndex = transcript.lastExplicitInput?.stepIndex ?? -1;
        state.pendingCompact = {
          host: 'antigravity', cardAction: 'app_auto_compact', createdAtMs: nowMs, appInputStepIndex,
          armedAtStepIndex: transcript.lastStepIndex, armedAtCompactStepIndex: transcript.lastCompactStepIndex,
        };
        let saved = false;
        const job = core.issueAppCompactJob({
          conversationId, state, transcript, continuePrompt, env, nowMs, receiptRequired: true,
          workspaceRoot: automatic ? automatic.workspaceRoot : transcript.cwd || cwd,
          allowEmptyKeep: Boolean(automatic), automaticTurn: automatic?.turn,
          beforeIssue: () => {
            saveSessionState(conversationId, state, env, 'antigravity', nowMs);
            saved = true;
          },
        });
        if (automatic && saved) {
          // Record the turn after publishing the ticket, before releasing the route lock.
          core.updateSessionTransaction(conversationId, env, 'antigravity', latest => {
            latest.lastAutomaticCompactTurn = automaticTurnKey;
            return true;
          }, nowMs);
        }
        if (!saved && changed && args.goal === '') {
          const latest = loadSessionState(conversationId, env, 'antigravity');
          if (applyUpdates(latest, { goal: '' })) saveSessionState(conversationId, latest, env, 'antigravity', nowMs);
        }
        return { job, keepChars: [...(job.state.keep ?? '')].length };
      });
      // Recovery notes remain available even when the executor cannot accept a ticket.
      if (!automatic && issued.refusal) saveSessionState(conversationId, state, env, 'antigravity', remember());
      return issued;
    });
    const issueWhenReady = async () => {
      let issued = issue();
      while (issued?.waitForHost) {
        waitedForHost = true;
        await waitForAppHost(directory, deadline);
        issued = issue();
      }
      return issued;
    };
    let job;
    let keepChars;
    try {
      let issued = await issueWhenReady();
      if (!issued) return;
      if (issued.refusal) return automatic ? false : appReply(false, { conversationId, reason: issued.refusal });
      ({ job, keepChars } = issued);
      if (!automatic && job?.issueBlockedReason === 'prior_target_unresolved' &&
          await askHostToCheckPriorTarget(job, appCompactAccess(core, env, pluginRoot))) {
        deadline = appNow() + appTiming.coldMs;
        issued = await issueWhenReady();
        if (issued?.refusal) return appReply(false, { conversationId, reason: issued.refusal });
        ({ job, keepChars } = issued ?? {});
      }
    } catch (err) {
      if (automatic) return false;
      if (err instanceof TypeError || /^(?:role|docs|board|MCP)/.test(err.message)) throw err;
      return appReply(false, { conversationId, reason: 'request_not_saved' });
    }
    if (automatic) {
      if (!job || !autoHost || job.issueBlockedReason) return false;
      const key = { conversationId, ticket: job.ticket, env };
      const deadline = Date.now() + 1500;
      for (;;) {
        const { host, ready } = appAdmission(directory, appCompactAccess(core, env, pluginRoot));
        const dead = !ready || !sameAppInstance(host, autoHost);
        const stopped = dead || Date.now() >= deadline;
        const current = core.readAppCompactJob(key);
        if (!current) return false;
        if (stopped || current.acceptedAtMs !== undefined || current.receiptConfirmedAtMs !== undefined ||
            current.finishedAtMs !== undefined) {
          const receipt = settleAdmittedReceipt(key, {
            acceptUntilMs: deadline, requiredHost: autoHost, deny: dead, now: Date.now,
            reason: stopped ? 'executor_not_ready' : undefined,
          }, ownerIsCurrent);
          if (dead) return false;
          if ((receipt.status === 'ok' || (receipt.status === 'finished' && receipt.job.phase === 'completed')) &&
              receipt.job.receiptConfirmedAtMs !== undefined && receipt.job.acceptedAtMs <= deadline &&
              receipt.job.acceptedInstanceId === autoHost.instanceId) return true;
          if (stopped || receipt.status !== 'pending') return false;
        }
        await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(40, deadline - Date.now()))));
      }
    }
    if (!job) return appReply(false, { conversationId, reason: 'keep_missing' });
    const detail = { conversationId, keepChars };
    if (job.issueBlockedReason) {
      const targetId = job.newConversationId || (job.executionConversationId !== conversationId ? job.executionConversationId : undefined) ||
        job.verifiedLegacyTargetId || job.createIntent?.responseId;
      const reason = job.issueBlockedReason;
      return appReply(false, { ...detail, reason, priorPhase: job.phase, priorReason: job.reason, targetId });
    }
    const key = { conversationId, ticket: job.ticket, env };
    try {
      const { reason } = await awaitAppReceipt(key, deadline, ownerIsCurrent);
      return appReply(!reason, { ...detail, ...(reason ? { reason } : {}) }, { conversationId, ticket: job.ticket });
    } catch {
      // The ticket lock decides whether the worker accepted this request before a refusal.
      const { reason } = settleReceipt(key, 'executor_not_ready', deadline, ownerIsCurrent);
      return appReply(!reason, { ...detail, ...(reason ? { reason } : {}) }, { conversationId, ticket: job.ticket });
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
    const observation = job && core.pollAppCompactJob({ conversationId, ticket: job.ticket, env, nowMs: appNow() });
    const landed = observation?.landed === true || observation?.outcome === 'checkpoint';
    const statuses = [...new Set([job?.reason, access.reason])].filter(Boolean)
      .map(code => core.appCompactReasonText(code, job?.finishedAtMs !== undefined, landed));
    const attempts = job && [
      ['压缩', job.compactAttempt?.count], ['原地续跑', job.resumeAttempt?.count],
      ['原会话唤醒', job.sourceWakeAttempt?.count ?? (job.createIntent?.wake ? 1 : 0)],
      ['空会话创建', job.createIntent?.attempts?.length],
      ['目标投递', job.targetAttempt?.count], ['原标题标记', job.sourceTitleAttempt?.count],
    ].filter(([, count]) => Number.isSafeInteger(count) && count > 0).map(([label, count]) => `${label} ${count} 次`);
    const checked = job?.lastCheckedAtMs ?? job?.finishedAtMs;
    return '- App 自动压缩：' + [
      support, phase, landed && '压缩已落盘', ...statuses,
      job?.phase === 'pending' && statuses.length ? unavailable : undefined,
      attempts?.length ? attempts.join('、') : job?.finishedAtMs !== undefined ? '投递 0 次' : undefined,
      Number.isFinite(checked) && `最后核对 ${new Date(checked).toISOString()}`,
    ].filter(Boolean).join(' · ');
  }

  function resolveSessionContext(msg, explicitId) {
    const fromMeta = appNativeId(msg);
    if (defaultHost === 'claude' && !managed) {
      const convId = resolveClaudeCallerSession({ cwd, env });
      if (!convId) return { host: 'claude' };
      const transcript = inspectHostTranscript({ host: 'claude', conversationId: convId, cwd, env });
      return { host: 'claude', convId, transcript, workspaceRoot: transcript.cwd || cwd, hasRealSessionId: true };
    }
    const host = !managed && defaultHost !== 'claude' && fromMeta ? 'antigravity' : defaultHost;
    const turn = managed ? resolveFutureAideTurnSession(env, host) : {};
    const nativeIds = { antigravity: env.ANTIGRAVITY_CONVERSATION_ID, codex: env.CODEX_THREAD_ID, claude: env.CLAUDE_SESSION_ID };
    const fallback = managed ? futureAideSessionKey(env) : host === 'antigravity' ? 'default-session' : `${host}-default`;
    const requestedId = managed
      ? turn.sessionId
      : [explicitId, host === 'antigravity' ? fromMeta : undefined, nativeIds[host]?.trim()].find(isSafeConversationId);
    const transcript = inspectHostTranscript({ host, conversationId: requestedId, cwd: turn.workspace || cwd, env });
    const convId = requestedId || (!managed && transcript.threadId) || fallback;
    if (!convId) throw new Error('缺少受管子代理的 ID 和轮次目录，无法隔离会话状态。');
    return { host, convId, transcript, workspaceRoot: turn.workspace || transcript.cwd || cwd, hasRealSessionId: convId !== fallback };
  }

  function writeManagedRequest(host, convId, pending, args, state, keepChars, workspaceRoot) {
    const directory = env.FUTUREAIDE_TURN_DIR?.trim();
    if (!directory) return false;
    try {
      const board = resolveSessionBoard(state, env);
      const role = resolveSessionRole(state, env);
      const docs = Array.isArray(state.docs) && state.docs.length ? state.docs : undefined;
      const constraints = state.constraints?.length ? state.constraints : undefined;
      const workspace = buildWorkspaceRecovery(state, env, { workspaceRoot });
      const roleCard = [
        ...workspace.blocks,
        ...(constraints ? [`${core.CONSTRAINTS_MARK}\n${constraints.join('\n')}`] : []),
      ].join('\n\n');
      writeJsonAtomically(path.join(directory, 'compact-switch-request.json'), {
        version: 1,
        host,
        target: env.FUTUREAIDE_MANAGED_TARGET || null,
        agentId: env.FUTUREAIDE_PARENT_AGENT_ID || null,
        taskId: futureAideTaskId(env) || null,
        runId: env.FUTUREAIDE_RUN_ID || env.FUTUREAIDE_PARENT_REQUEST_ID || null,
        sessionId: env.FUTUREAIDE_SESSION_ID || convId,
        ticket: pending.ticket,
        slashCommand: pending.slashCommand,
        continuePrompt: args.continuePrompt || null,
        keepChars,
        recovery: {
          ...(role && { role }),
          ...(docs && { docs }),
          goal: typeof state.goal === 'string' ? state.goal : '',
          keep: state.keep ?? '',
          roleCard,
          ...(constraints && { constraints }),
          ...(board && { board }),
        },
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
          'board 相对路径下未找到文件，请传入看板文件的绝对路径。'
        );
      }
      return candidate;
    }
    const normalized = path.normalize(b);
    try {
      if (fs.statSync(normalized).isDirectory()) {
        throw new Error('board 须指向 Markdown 文件。');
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
    if (args.keep !== undefined && typeof args.keep !== 'string') {
      throw new TypeError('keep 须为字符串，空串清除。');
    }
    const constraints = args.constraints === undefined ? undefined : core.normalizeConstraints(args.constraints);
    if (args.replaceDocs !== undefined && args.docs !== undefined) {
      throw new TypeError('docs 和 replaceDocs 请只传一项。');
    }
    const nextDocs = args.replaceDocs !== undefined ? core.normalizeDocs(args.replaceDocs)
      : args.docs === undefined ? undefined : core.mergeDocs(state.docs, args.docs);
    const hasRole = args.role !== undefined;
    const nextRole = hasRole ? (core.normalizeRoleInput(args.role) || undefined) : undefined;
    let nextBoard;
    let nextGoal;
    let nextPaused;

    if (args.board !== undefined) {
      if (typeof args.board !== 'string') throw new TypeError('board 须为文件路径字符串。');
      nextBoard = args.board.trim() ? validateAndResolveBoardPath(args.board) : undefined;
    }
    if (args.goal !== undefined) {
      if (typeof args.goal !== 'string') throw new TypeError('goal 须为字符串，空串清除。');
      nextGoal = args.goal;
    }
    if (typeof args.paused === 'boolean') {
      nextPaused = args.paused;
    }

    let changed = false;
    if (constraints !== undefined && !isDeepStrictEqual(state.constraints, constraints)) {
      state.constraints = constraints;
      changed = true;
    }
    if (nextDocs !== undefined && !isDeepStrictEqual(state.docs ?? [], nextDocs)) {
      state.docs = nextDocs;
      changed = true;
    }
    if (hasRole && state.role !== nextRole) {
      state.role = nextRole;
      changed = true;
    }
    if (args.board !== undefined && state.board !== nextBoard) {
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
    if (changed) state.initPrompted = true;
    return changed;
  }

  function formatStatusReport(host, state, transcript, resident) {
    const peak = Math.max(state.peakContextTokens || 0, transcript.maxContextTokensSeen || 0);
    const current = resident.currentContextTokens;
    const ctxStr =
      current > 0
        ? `${current.toLocaleString('en-US')} tokens（历史峰值 ${peak.toLocaleString('en-US')} tokens，日志 ${(transcript.bytes / 1024).toFixed(1)} KB / ${transcript.lineCount} 行）`
        : peak > 0
          ? `刚完成压缩待新轮读数（历史峰值 ${peak.toLocaleString('en-US')} tokens，日志 ${(transcript.bytes / 1024).toFixed(1)} KB / ${transcript.lineCount} 行）`
          : '尚无 token 读数（首轮或新会话）';

    const hostTitle = { codex: 'Codex', antigravity: 'Antigravity', claude: 'Claude' }[host];
    const guardDesc =
      host === 'codex'
        ? '开启（真实 rollout Token 直读 + CLI/App 自主触发 /compact + restore 一键原样恢复）'
        : host === 'antigravity'
          ? '开启（首用提示三要素 + 高水位预警 + 自动检测压缩并原样恢复）'
          : '开启';

    const docsCount = Array.isArray(state.docs) ? state.docs.length : 0;
    const lines = [
      `压缩开关（${hostTitle} v${PLUGIN_VERSION}）${transcript.model ? `｜模型：${transcript.model}` : ''}`,
      `- 当前上下文用量：${ctxStr}`,
      `- 守护状态：${state.paused ? '已暂停' : guardDesc}`,
      `- 角色：${resolveSessionRole(state, env) ?? '未设'}`,
      `- 文档与地图：${docsCount ? `已存 ${docsCount} 条` : '未设'}${resolveSessionBoard(state, env) ? '（另绑看板）' : ''}`,
      `- 核心目标：${state.goal ? `${[...state.goal].slice(0, 100).join('')}${[...state.goal].length > 100 ? '…' : ''}` : '未设'}`,
      `- 极简补充（keep）：${state.keep ? `已存（${[...state.keep].length} 字，更新于 ${state.keepUpdatedAt ?? '未知'}）` : '未存'}`,
      ...(host === 'antigravity'
        ? [
            `- 已拦截恢复压缩次数：${state.compactionCount || 0}`,
          ]
        : []),
      `- 恢复包总字数：${resident.totalChars.toLocaleString('en-US')} 字（${resident.parts.map((p) => `${p.label}:${p.chars}字${p.ok && p.note ? `[${p.note}]` : ''}`).join('，') || '无'}）`,
    ];
    return lines.join('\n');
  }

  async function executeToolCall(name, args, msg, { clientSupportsMcpUi }) {
    if (name === 'compact_switch_consume_ticket') {
      if (args.action === 'poll_app_job') {
        if (!clientSupportsMcpUi || singleTurnCli || defaultHost === 'claude') throw new Error(`Unknown tool: ${name}`);
        const fromMeta = appNativeId(msg);
        let result;
        try {
          result = !fromMeta || fromMeta !== args.conversationId
            ? { status: 'not_applied', terminal: true, reason: 'ticket_unknown' }
            : core.pollAppCompactJob({ conversationId: args.conversationId, ticket: args.ticket, env, nowMs: appNow() });
        } catch {
          result = { status: 'waiting', terminal: false };
        }
        if (result.reason) {
          const reasonCode = result.reason;
          const reasonText = core.appCompactReasonText(reasonCode, result.terminal, result.landed);
          result = { ...result, reason: reasonText, reasonCode, reasonText };
        }
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      }
      const { host, convId, workspaceRoot } = resolveSessionContext(msg, args.conversationId);
      if (!convId) throw new Error('Claude Code did not provide a session ID.');
      const { snapshot: _snapshot, ...result } = consumePendingCompactTicket({
        host,
        conversationId: convId,
        ticket: typeof args.ticket === 'string' ? args.ticket : '',
        action: args.action === 'report' ? 'report' : 'poll_and_consume',
        force: Boolean(args.force),
        reportStatus: typeof args.reportStatus === 'string' ? args.reportStatus : undefined,
        detail: typeof args.detail === 'string' ? args.detail : undefined,
        cwd, workspaceRoot,
        env,
      });
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    }

    if (name !== 'compact_switch_status' && name !== 'compact_switch_compact') {
      throw new Error(`Unknown tool: ${name}`);
    }

    const nativeId = appNativeId(msg);
    const app = clientSupportsMcpUi && !singleTurnCli && defaultHost !== 'claude';
    const appHost = app && (Boolean(nativeId) || defaultHost === 'antigravity');
    const mode = args.mode || (args.handover === true ? 'handover' : 'compact');
    if (appHost && name === 'compact_switch_compact' && mode === 'compact') {
      return requestAppCompact(nativeId, args);
    }
    const { host, convId, transcript, workspaceRoot, hasRealSessionId } = resolveSessionContext(msg);
    if (!convId) {
      if (name === 'compact_switch_compact') return { content: [{ type: 'text', text: unavailable }] };
      throw new Error('Claude Code did not provide a session ID.');
    }
    if (name === 'compact_switch_status') {
      const writesState = args.role !== undefined || args.docs !== undefined || args.replaceDocs !== undefined || args.goal !== undefined ||
        typeof args.keep === 'string' || args.constraints !== undefined || args.board !== undefined ||
        typeof args.paused === 'boolean';
      const readOrUpdate = () => {
          const state = loadSessionState(convId, env, host);
          const changed = applyUpdates(state, args);
          const writesKeep = typeof args.keep === 'string';
          if (writesKeep) {
            state.keep = args.keep;
            state.keepUpdatedAt = new Date().toISOString();
            state.initPrompted = true;
          }
          if (changed || writesKeep) saveSessionState(convId, state, env, host);
          const recovery = host === 'codex' && args.restore === true ? core.claimCodexRecovery(convId, env, transcript) : {};
          return { state, ...recovery };
      };
      const { state, snapshot } = writesState ? core.withSessionRoute(convId, env, host, readOrUpdate) : readOrUpdate();
      const recovery = core.applyRecoverySnapshot(state, snapshot);
      const missed = host === 'antigravity' && !singleTurnCli && core.isAppConversationId(convId)
        ? core.claimAppCompactMiss({ conversationId: convId, env })
        : '';
      if (args.constraints !== undefined && Object.keys(args).length === 1) {
        return { content: [{ type: 'text', text: [missed, saved].filter(Boolean).join('\n\n') }] };
      }
      // A live interactive Claude process cannot be compacted from here, so the warning must not ask for compact.
      const live = host === 'claude' && !managed && !singleTurnCli && hasRealSessionId &&
        Boolean(core.findLiveClaudeSessionHolder?.({ id: convId, env }));
      const current = core.currentContextTokens(recovery, transcript);
      const warning = highContextWarning(current, host, transcript.contextWindowTokens, env, false, live);
      const reply = text => ({ content: [{ type: 'text', text: [warning, missed, text].filter(Boolean).join('\n\n') }] });
      if (writesState && args.restore !== true && args.diagnose !== true) {
        return reply(saved);
      }
      const resident = buildResidentPayload(recovery, env, { transcript, workspaceRoot });
      if (args.restore === true) return reply(resident.text);
      if (args.diagnose !== true) return reply(resident.text || unsaved);
      const status = formatStatusReport(host, state, transcript, resident) +
        (appHost ? `\n${appStatus(nativeId)}` : '');
      return reply(status);
    }

    const handoverCleanup =
      mode === 'handover'
        ? normalizeHandoverCleanupOptions({ cleanupOld: args.cleanupOld, maxArchived: args.maxArchived })
        : undefined;
    const desktop = app && host === 'antigravity' && hasRealSessionId;
    const hasLs = host === 'antigravity' && hasRealSessionId && !singleTurnCli &&
      Boolean(env.ANTIGRAVITY_LS_ADDRESS?.trim() && env.ANTIGRAVITY_CSRF_TOKEN?.trim());
    const slashCommand = buildCompactSlashCommand({ host, continuePrompt: args.continuePrompt });
    // A live interactive Claude process keeps the conversation in memory; only native compaction reaches it.
    const liveHolder = mode === 'compact' && host === 'claude' && !managed && !singleTurnCli && hasRealSessionId &&
      core.findLiveClaudeSessionHolder({ id: convId, env });
    let prepared;
    try {
      if (managed) loadSessionState(convId, env, host);
      prepared = core.updateSessionTransaction(convId, env, host, state => {
        const activeApp = host === 'antigravity' && core.isAppConversationId(convId) && core.readAppCompactJob({ conversationId: convId, env });
        if (mode === 'compact' && activeApp && activeApp.finishedAtMs === undefined) return { routeApp: true };
        state.peakContextTokens = Math.max(state.peakContextTokens || 0, transcript.latestContextTokens);
        applyUpdates(state, args);
        if (liveHolder) {
          if (typeof args.keep === 'string') {
            state.keep = args.keep;
            state.keepUpdatedAt = new Date().toISOString();
            state.initPrompted = true;
          }
          return { state, native: true };
        }
        const reusable = mode === 'compact' && !managed && core.reusableCompactTicket(state, transcript, env);
        const keep = typeof args.keep === 'string' ? args.keep : state.keep;
        const hasPayload = core.hasSavedMemory({ ...state, ...(typeof keep === 'string' ? { keep } : {}) }, env);
        if (!reusable && (!hasPayload || (mode === 'compact' && !managed && core.hasDispatchedCompact(state, transcript, env)))) return;
        const now = new Date().toISOString();
        if (!reusable || typeof args.keep === 'string') {
          state.keep = typeof keep === 'string' ? keep : '';
          state.keepUpdatedAt = now;
          state.initPrompted = true;
        }
        if (reusable) {
          if (!reusable.consumedAt) core.refreshCompactTicketSnapshot(reusable, state);
          return { state, pending: reusable, reused: true };
        }
        if (handoverCleanup) {
          state.pendingHandoverOptions = handoverCleanup;
        }

        let pending;

        if (mode === 'compact') {
          state.pendingContinuePrompt = typeof args.continuePrompt === 'string' && args.continuePrompt.trim() ? args.continuePrompt : undefined;
          if (host === 'antigravity') {
            state.lastRecoveryModelStepIndex = null;
          }
          pending = armPendingCompactTicket({
            host, state, transcript, continuePrompt: args.continuePrompt, env,
            cardAction: app && hasRealSessionId ? 'auto_slash_compact' : undefined,
          });
          if (!managed && !app && hasRealSessionId && !singleTurnCli) {
            pending.workerState = env.COMPACT_SWITCH_DISABLE_CLI_DAEMON === '1' ? 'disabled' : 'starting';
          }
        } else if (mode === 'handover' && desktop && !hasLs) {
          pending = armPendingCompactTicket({ host, state, transcript, cardAction: 'auto_handover_new', env });
        } else {
          if (mode === 'inject_now') state.armImmediateInject = true;
          if (state.pendingCompact && !state.pendingCompact.consumedAt) state.pendingCompact.consumedAt = now;
        }

        return { state, pending };
      });
    } catch (err) {
      if (err instanceof TypeError || /^(?:role|docs|board|MCP)/.test(err.message)) throw err;
      return { content: [{ type: 'text', text: unavailable }] };
    }
    if (!prepared) return { content: [{ type: 'text', text: unavailable }] };
    if (prepared.routeApp) return requestAppCompact(convId, args, undefined, true);
    const { state, pending, reused, native } = prepared;
    const keepChars = [...(pending?.snapshot?.keep ?? state.keep ?? '')].length;
    const resident = buildResidentPayload(state, env, { transcript, workspaceRoot });
    const result = {
      mode,
      host,
      conversationId: convId,
      slashCommand: pending?.slashCommand || slashCommand,
      handoverPrompt: buildHandoverPrompt({ conversationId: convId, state, env, workspaceRoot, resident }),
      keepChars,
      residentChars: resident.totalChars,
      contextTokens: transcript.latestContextTokens,
      model: transcript.model || null,
      role: resolveSessionRole(state, env) || null,
      hasBoard: Boolean(resolveSessionBoard(state, env)),
      ...(pending?.cardAction ? { cardAction: pending.cardAction } : {}),
      ...(pending?.ticket ? {
        ticket: pending.ticket,
        ticketExpiresAtMs: pending.expiresAtMs,
        ticketTtlMs: pending.expiresAtMs - pending.createdAtMs,
      } : {}),
    };
    const reply = text => ({
      content: [{ type: 'text', text }],
      structuredContent: result,
      ...(host !== 'claude' ? { _meta: { ui: { resourceUri: COMPACT_CARD_URI } } } : {}),
    });
    if (mode === 'handover') {
      result.newConversationId = null;
      result.cleanupOld = handoverCleanup.cleanupOld;
      result.maxArchived = handoverCleanup.maxArchived;
      if (pending) return reply('停止后自动换新续跑');
      if (hasLs) {
        try {
          const res = await performProactiveHandover({
            conversationId: convId,
            state,
            transcript,
            workspaceRoot,
            title: args.title,
            model: args.model,
            cleanupOld: handoverCleanup.cleanupOld,
            maxArchived: handoverCleanup.maxArchived,
            env,
          });
          result.newConversationId = res.newConversationId || null;
          result.model = res.model || null;
          result.title = res.title || null;
          return reply(result.newConversationId ? '已换新续跑' : unavailable);
        } catch {
          return reply(unavailable);
        }
      }
      return reply(unavailable);
    }

    if (mode === 'compact') {
      result.cliDaemonSpawned = false;
      if (managed) {
        result.managedRequestWritten = writeManagedRequest(host, convId, pending, args, state, keepChars, workspaceRoot);
        return reply(result.managedRequestWritten ? queued : unavailable);
      }
      if (singleTurnCli || !hasRealSessionId) return reply(unavailable);
      if (app) return reply(queued);
      // The Node server cannot reach a conversation a live interactive Claude process holds: say so and how to fix it.
      if (native) return reply(core.CLAUDE_LIVE_SESSION_NOTICE);
      if (reused) return reply(await core.awaitCompactWorker(convId, pending, env, host) ? queued : unavailable);
      result.cliDaemonSpawned = await spawnDetachedCliAutoCompact({ host, convId, ticket: pending.ticket, cwd, env });
      if (env.COMPACT_SWITCH_DISABLE_CLI_DAEMON !== '1') core.settleCompactWorker(convId, pending.ticket,
        result.cliDaemonSpawned, env, host);
      return reply(result.cliDaemonSpawned ? queued : unavailable);
    }

    return reply(saved);
  }

  async function handleToolCall(name, args = {}, msg, { clientSupportsMcpUi = false } = {}) {
    const result = await executeToolCall(name, args, msg, { clientSupportsMcpUi });
    // The running stdio transport passes its request through even after a runtime-only reload.
    if (name !== 'compact_switch_compact' || msg?.method !== 'tools/call') return result;

    const { structuredContent: details, _meta, ...visible } = result;
    if (!clientSupportsMcpUi || singleTurnCli || defaultHost === 'claude' || !details) return visible;
    const { host, mode, cardAction, appStatus, keepChars, conversationId, ticket,
      ticketExpiresAtMs, ticketTtlMs, slashCommand, handoverPrompt, newConversationId, model } = details;
    const manualCompact = host === 'antigravity' && mode === 'compact' && !cardAction;
    const card = cardAction === 'app_auto_compact' ? _meta?.[COMPACT_CARD_RESULT_META] ?? { cardAction, appStatus } : {
      host, mode, cardAction, keepChars,
      ...(ticket ? { conversationId, ticket, ticketExpiresAtMs, ticketTtlMs } : {}),
      ...(cardAction === 'auto_slash_compact' ? { slashCommand } : {}),
      ...(cardAction === 'auto_handover_new' ? { handoverPrompt } : {}),
      ...(manualCompact ? { conversationId, handoverPrompt } : {}),
      ...(newConversationId ? { newConversationId, model } : {}),
    };
    return { ...visible, _meta: { ..._meta, [COMPACT_CARD_RESULT_META]: card } };
  }

  function listTools({ clientSupportsMcpUi = false } = {}) {
    const showAppTool = clientSupportsMcpUi && !singleTurnCli && defaultHost !== 'claude';
    return { tools: showAppTool ? [...tools, APP_TICKET_TOOL] : tools };
  }

  // An already running stdio transport may still read tools directly on reload.
  return { version: PLUGIN_VERSION, cardUri: COMPACT_CARD_URI, tools, listTools, handleToolCall, listResources, readResource,
    requestAutomaticAppCompact: candidate => requestAppCompact(candidate.conversationId, {}, candidate) };
}
