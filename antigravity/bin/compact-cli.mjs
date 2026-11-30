#!/usr/bin/env node
// CLI companion for Antigravity compact-switch.
// When invoked from `run_command`, inherits ANTIGRAVITY_CONVERSATION_ID,
// ANTIGRAVITY_LS_ADDRESS, ANTIGRAVITY_CSRF_TOKEN, and ANTIGRAVITY_PROJECT_ID,
// allowing 1-command status, memo arming, or immediate proactive session handover!
import path from 'node:path';
import {
  buildResidentPayload,
  inspectTranscript,
  loadSessionState,
  performProactiveHandover,
  saveSessionState,
} from '../src/core.mjs';

function parseArgs(argv) {
  const [cmd = 'status', ...rest] = argv;
  const opts = { cmd };
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === '--id') opts.id = rest[++i];
    else if (a === '--role') opts.role = rest[++i];
    else if (a === '--board') opts.board = rest[++i];
    else if (a === '--goal') opts.goal = rest[++i];
    else if (a === '--keep') opts.keep = rest[++i];
    else if (a === '--title') opts.title = rest[++i];
    else if (a === '--model') opts.model = rest[++i];
    else if (a === '--archive-current') opts.archiveCurrent = true;
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const convId = opts.id || process.env.ANTIGRAVITY_CONVERSATION_ID;
if (!convId) {
  process.stderr.write('Missing conversation ID (pass --id <uuid> or run inside Antigravity shell).\n');
  process.exit(1);
}

const state = loadSessionState(convId, process.env);
const transcript = inspectTranscript(convId, undefined, process.env);
if (!state.autoGoal && transcript.firstUserRequest) state.autoGoal = transcript.firstUserRequest;
if (opts.role) {
  const cleanRole = String(opts.role).trim();
  if (!/^[A-Za-z0-9_-]+$/.test(cleanRole)) {
    process.stderr.write(`Invalid --role "${cleanRole}" (only letters, digits, _ and - allowed).\n`);
    process.exit(1);
  }
  state.role = cleanRole;
}
if (opts.board) state.board = path.resolve(opts.board);
if (opts.goal) state.goal = opts.goal;
if (opts.keep) {
  state.keep = opts.keep;
  state.keepUpdatedAt = new Date().toISOString();
}
saveSessionState(convId, state, process.env);

if (opts.cmd === 'status' || opts.cmd === 'save') {
  const resident = buildResidentPayload(state, process.env);
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        conversationId: convId,
        contextTokens: transcript.latestContextTokens,
        peakContextTokens: Math.max(state.peakContextTokens || 0, transcript.maxContextTokensSeen || 0),
        role: state.role ?? null,
        board: state.board ?? null,
        goal: state.goal || state.autoGoal || null,
        hasKeep: Boolean(state.keep),
        residentChars: resident.totalChars,
        compactionCount: state.compactionCount || 0,
      },
      null,
      2
    )}\n`
  );
} else if (opts.cmd === 'handover') {
  const res = await performProactiveHandover({
    conversationId: convId,
    state,
    title: opts.title,
    model: opts.model,
    archiveCurrent: Boolean(opts.archiveCurrent),
    env: process.env,
  });
  process.stdout.write(`${JSON.stringify({ ok: true, ...res }, null, 2)}\n`);
} else {
  process.stderr.write(`Unknown command: ${opts.cmd} (expected status | save | handover)\n`);
  process.exit(1);
}
