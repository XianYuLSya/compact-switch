#!/usr/bin/env node
// CLI companion for compact-switch (Antigravity + Codex).
// Supports status, save, restore, and proactive same-model session handover!
import path from 'node:path';
import {
  PLUGIN_VERSION,
  buildResidentPayload,
  applyRecoverySnapshot,
  claimCodexRecovery,
  contextWatermark,
  detectHost,
  futureAideSessionKey,
  highContextWarning,
  inspectHostTranscript,
  isFutureAideManagedCli,
  isSafeConversationId,
  loadSessionState,
  mergeDocs,
  normalizeHandoverCleanupOptions,
  normalizeConstraints,
  normalizeRoleInput,
  performProactiveHandover,
  reconcileHandoverConversations,
  resolveFutureAideTurnSession,
  resolveSessionRole,
  saveSessionState,
  spawnDetachedHandoverReconciler,
} from '../src/core.mjs';

const invalidSessionId = 'Invalid session ID. Check --id or run inside a supported session.\n';

function parseArgs(argv) {
  const [cmd = 'status', ...rest] = argv;
  if (!['status', 'save', 'restore', 'handover', 'finish-handover', 'reconcile-handover'].includes(cmd)) {
    process.stderr.write('Unknown command. Use status, save, restore or handover.\n');
    process.exit(1);
  }
  const opts = { cmd };
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    const inline = /^(--(?:role|board|goal|keep|constraint|title|model))=([\s\S]*)$/.exec(arg);
    const a = inline ? inline[1] : arg;
    const value = () => {
      if (inline) return inline[2];
      const next = rest[++i];
      if (next === undefined || next.startsWith('--')) {
        process.stderr.write(`${a} 后须提供值。\n`);
        process.exit(1);
      }
      return next;
    };
    if (a === '--host') opts.host = value();
    else if (a === '--id') {
      opts.id = value();
      if (!opts.id.trim()) {
        process.stderr.write(invalidSessionId);
        process.exit(1);
      }
    } else if (a === '--from') opts.from = value();
    else if (a === '--to') opts.to = value();
    else if (a === '--role') opts.role = value();
    else if (a === '--doc') (opts.docs ??= []).push(value());
    else if (a === '--clear-docs') { opts.docs = []; opts.clearDocs = true; }
    else if (a === '--board') opts.board = value();
    else if (a === '--goal') opts.goal = value();
    else if (a === '--keep') opts.keep = value();
    else if (a === '--constraint') (opts.constraints ??= []).push(value());
    else if (a === '--clear-constraints') opts.constraints = [];
    else if (a === '--title') opts.title = value();
    else if (a === '--model') opts.model = value();
    else if (a === '--cleanup-old') opts.cleanupOld = value();
    else if (a === '--archive-current') opts.archiveCurrent = true;
    else if (a === '--delete' || a === '--delete-current') opts.cleanupOld = 'delete';
    else if (a === '--keep-current') opts.cleanupOld = 'keep';
    else if (a === '--keep-archived' || a === '--max-archived') opts.maxArchived = value();
    else if (a === '--restore') opts.restore = true;
    else {
      process.stderr.write('无法识别参数。文档用 --doc 逐条传入，替换时先加 --clear-docs。\n');
      process.exit(1);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const reconcile = opts.cmd === 'finish-handover' || opts.cmd === 'reconcile-handover';
let cleanOpts;
if (opts.cmd === 'handover' || reconcile) {
  try {
    cleanOpts = normalizeHandoverCleanupOptions({
      cleanupOld: opts.cleanupOld ?? (opts.cmd === 'handover' && opts.archiveCurrent ? 'archive' : undefined),
      maxArchived: opts.maxArchived,
    });
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}
const host = detectHost({
  argv: opts.host ? ['--host', opts.host] : [],
  env: process.env,
});

const managed = isFutureAideManagedCli();
const turn = managed ? resolveFutureAideTurnSession(process.env, host) : {};
const initialId = managed ? turn.sessionId : opts.id ??
  (host === 'codex'
    ? process.env.CODEX_THREAD_ID?.trim()
    : process.env.ANTIGRAVITY_CONVERSATION_ID?.trim());

if (initialId && !isSafeConversationId(initialId)) {
  process.stderr.write(invalidSessionId);
  process.exit(1);
}

const transcript = inspectHostTranscript({
  host,
  conversationId: initialId || undefined,
  cwd: turn.workspace || process.cwd(),
  env: process.env,
});

const convId = initialId || transcript.threadId || (managed ? futureAideSessionKey() : undefined);

if (reconcile) {
  const res = await reconcileHandoverConversations({
    fromConversationId: opts.from,
    toConversationId: opts.to || convId,
    cleanupOld: cleanOpts.cleanupOld,
    maxArchived: cleanOpts.maxArchived,
    env: process.env,
  });
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  process.exit(res.ok === false ? 1 : 0);
}

if (!convId) {
  process.stderr.write('Missing conversation/thread ID (pass --id <uuid> or run inside Antigravity/Codex session).\n');
  process.exit(1);
}

const state = loadSessionState(convId, process.env, host);
let shouldSave = opts.cmd === 'save';
if (opts.role !== undefined) {
  try {
    const cleanRole = normalizeRoleInput(opts.role);
    state.role = cleanRole || undefined;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
  state.initPrompted = true;
  shouldSave = true;
}
if (opts.docs !== undefined) {
  try { state.docs = mergeDocs(opts.clearDocs ? [] : state.docs, opts.docs); }
  catch (error) {
    if (!(error instanceof TypeError)) throw error;
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
  state.initPrompted = true;
  shouldSave = true;
}
if (opts.board) {
  state.board = path.resolve(opts.board);
  state.initPrompted = true;
  shouldSave = true;
}
if (opts.goal !== undefined) {
  state.goal = opts.goal;
  state.initPrompted = true;
  shouldSave = true;
}
if (opts.keep !== undefined) {
  state.keep = opts.keep;
  state.keepUpdatedAt = new Date().toISOString();
  state.initPrompted = true;
  shouldSave = true;
}
if (opts.constraints !== undefined) {
  try { state.constraints = normalizeConstraints(opts.constraints); }
  catch (error) {
    if (!(error instanceof TypeError)) throw error;
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
  state.initPrompted = true;
  shouldSave = true;
}
if (shouldSave) {
  saveSessionState(convId, state, process.env, host);
}

if (
  host === 'antigravity' &&
  state.pendingHandoverCleanup &&
  process.env.ANTIGRAVITY_LS_ADDRESS?.trim() &&
  process.env.ANTIGRAVITY_CSRF_TOKEN?.trim()
) {
  spawnDetachedHandoverReconciler({
    fromConversationId: state.pendingHandoverCleanup.fromConversationId,
    toConversationId: convId,
    cleanupOld: state.pendingHandoverCleanup.cleanupOld,
    maxArchived: state.pendingHandoverCleanup.maxArchived,
    projectId: state.pendingHandoverCleanup.projectId,
    baseTitle: state.pendingHandoverCleanup.baseTitle,
    env: process.env,
  });
}

const warning = highContextWarning(transcript.latestContextTokens, host, transcript.contextWindowTokens);
const workspaceRoot = turn.workspace || transcript.cwd || process.cwd();
if (opts.cmd === 'restore' || opts.restore) {
  const { snapshot } = host === 'codex' ? claimCodexRecovery(convId, process.env, transcript) : {};
  const resident = buildResidentPayload(applyRecoverySnapshot(state, snapshot), process.env, { restore: true, transcript, workspaceRoot });
  const text = [highContextWarning(resident.currentContextTokens, host, transcript.contextWindowTokens),
    resident.text].filter(Boolean).join('\n\n');
  if (text) process.stdout.write(`${text}\n`);
} else if (opts.cmd === 'status' || opts.cmd === 'save') {
  const resident = buildResidentPayload(state, process.env, { workspaceRoot });
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        version: PLUGIN_VERSION,
        host,
        model: transcript.model ?? null,
        contextTokens: transcript.latestContextTokens,
        contextWindowTokens: contextWatermark(transcript.latestContextTokens, host, transcript.contextWindowTokens).window ?? null,
        peakContextTokens: Math.max(state.peakContextTokens || 0, transcript.maxContextTokensSeen || 0),
        role: resolveSessionRole(state, process.env) ?? null,
        docs: Array.isArray(state.docs) ? state.docs : [],
        hasBoard: Boolean(state.board),
        goal: state.goal || null,
        ...(state.constraints !== undefined && { constraints: state.constraints }),
        hasKeep: Boolean(state.keep),
        residentChars: resident.totalChars,
        compactionCount: state.compactionCount || 0,
        ...(warning ? { highWatermarkWarning: warning } : {}),
      },
      null,
      2
    )}\n`
  );
} else if (opts.cmd === 'handover') {
  const res = await performProactiveHandover({
    conversationId: convId,
    state,
    transcript,
    workspaceRoot,
    title: opts.title,
    model: opts.model,
    cleanupOld: cleanOpts.cleanupOld,
    maxArchived: cleanOpts.maxArchived,
    env: process.env,
  });
  process.stdout.write(`${JSON.stringify({ ok: true, ...res }, null, 2)}\n`);
}
