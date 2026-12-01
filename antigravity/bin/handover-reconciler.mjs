#!/usr/bin/env node
// Detached background reconciler for Antigravity proactive session handover:
// Waits until the newly created successor conversation is alive, then silently archives (or deletes)
// the predecessor session and retains only the newest N (default 3) archived conversations sharing
// the same `<baseName>` within the same `projectId`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MAX_ARCHIVED_HANDOVERS, reconcileHandoverConversations } from '../src/core.mjs';

function parseCliArgs(argv) {
  const opts = {
    fromConversationId: '',
    toConversationId: '',
    cleanupOld: 'archive',
    maxArchived: DEFAULT_MAX_ARCHIVED_HANDOVERS,
    projectId: undefined,
    baseTitle: undefined,
    settleMs: undefined,
    waitMs: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--from') opts.fromConversationId = String(argv[++i] || '').trim();
    else if (a === '--to') opts.toConversationId = String(argv[++i] || '').trim();
    else if (a === '--cleanup-old') opts.cleanupOld = String(argv[++i] || 'archive').trim();
    else if (a === '--delete') opts.cleanupOld = 'delete';
    else if (a === '--max-archived' || a === '--keep-archived') opts.maxArchived = Number(argv[++i]);
    else if (a === '--project-id') opts.projectId = String(argv[++i] || '').trim() || undefined;
    else if (a === '--base-title') opts.baseTitle = String(argv[++i] || '').trim() || undefined;
    else if (a === '--settle-ms') opts.settleMs = Number(argv[++i]);
    else if (a === '--wait-ms') opts.waitMs = Number(argv[++i]);
  }
  return opts;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runHandoverReconciler({
  fromConversationId,
  toConversationId,
  cleanupOld = 'archive',
  maxArchived = DEFAULT_MAX_ARCHIVED_HANDOVERS,
  projectId,
  baseTitle,
  settleMs,
  waitMs,
  env = process.env,
} = {}) {
  const rawSettle = settleMs ?? env.COMPACT_SWITCH_HANDOVER_SETTLE_MS;
  const initialDelay =
    rawSettle !== undefined && String(rawSettle).trim() !== '' && Number.isFinite(Number(rawSettle))
      ? Math.max(0, Number(rawSettle))
      : 400;
  const rawWait = waitMs ?? env.COMPACT_SWITCH_HANDOVER_WAIT_MS;
  const targetWaitMs =
    rawWait !== undefined && String(rawWait).trim() !== '' && Number.isFinite(Number(rawWait))
      ? Math.max(0, Number(rawWait))
      : 15000;

  if (initialDelay > 0) {
    await sleep(initialDelay);
  }

  return reconcileHandoverConversations({
    fromConversationId,
    toConversationId,
    cleanupOld,
    maxArchived,
    projectId,
    baseTitle,
    waitForTargetAliveMs: targetWaitMs,
    env,
  });
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

const invokedDirectly =
  Boolean(process.argv[1]) &&
  (() => {
    const a = safeRealpath(process.argv[1]);
    const b = safeRealpath(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  })();

if (invokedDirectly) {
  const opts = parseCliArgs(process.argv.slice(2));
  await runHandoverReconciler({ ...opts, env: process.env }).catch(() => {});
}
