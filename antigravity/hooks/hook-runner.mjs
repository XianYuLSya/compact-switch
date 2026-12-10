#!/usr/bin/env node
// Antigravity SessionStart & PreInvocation lifecycle hook runner for compact-switch.
// Reads JSON payload from stdin and writes JSON result (`{}` or `{ injectSteps: [...] }`) to stdout.
import { readFileSync, writeSync } from 'node:fs';
import * as core from '../src/core.mjs';
import { createMcpRuntime, spawnDetachedCliAutoCompact } from '../src/mcp-runtime.mjs';

async function settleHardWater(candidate, payload, env) {
  const { conversationId, endpoint, turn } = candidate;
  if (endpoint === 'antigravity') return createMcpRuntime(core, { env }).requestAutomaticAppCompact(candidate);
  const targetCwd = core.hookWorkspaceRoot(payload) || process.cwd();
  const host = 'antigravity';
  const reserved = core.updateSessionTransaction(conversationId, env, host, state => {
    if (state.paused || state.lastAutomaticCompactTurn === `${endpoint}:${turn}`) return;
    state.lastAutomaticCompactTurn = `${endpoint}:${turn}`;
    return true;
  });
  if (!reserved) return;
  if (env.COMPACT_SWITCH_DISABLE_CLI_DAEMON === '1' || !core.compactExecutableAvailable(core.resolveAgyExecutable(env), env)) return false;
  const pending = core.updateSessionTransaction(conversationId, env, host, state => {
    const app = core.readAppCompactJob({ conversationId, env });
    if (state.paused || (app && app.finishedAtMs === undefined)) return;
    const native = core.resolveNativeHookTranscript(payload, conversationId, env);
    if (native?.endpoint !== endpoint) return;
    const { transcript } = native;
    const input = transcript?.lastExplicitInput;
    if (!input || input.stepIndex !== candidate.transcript.lastExplicitInput?.stepIndex ||
      (input.turnId ?? `step:${input.stepIndex}`) !== turn || !core.automaticAgyWatermark(transcript, env)) return;
    const existing = core.reusableCompactTicket(state, transcript, env);
    if (existing) return { ...existing, reused: true };
    if (core.hasDispatchedCompact(state, transcript, env)) return;
    state.keep ??= '';
    const created = core.armPendingCompactTicket({ host, state, transcript: { ...transcript, activeTurnId: input.turnId },
      env, automatic: true, automaticTurn: turn });
    created.workerState = 'starting';
    return created;
  });
  if (!pending) return false;
  if (pending.reused) return core.awaitCompactWorker(conversationId, pending, env, host);
  const spawned = await spawnDetachedCliAutoCompact({ host, convId: conversationId, ticket: pending.ticket,
    cwd: targetCwd, env, transcriptPath: candidate.transcript.path });
  core.settleCompactWorker(conversationId, pending.ticket, spawned, env, host);
  return spawned;
}

const argv = process.argv.slice(2);
let cliEvent = '';
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '--event' && argv[i + 1]) {
    cliEvent = String(argv[++i]).trim();
  } else if (String(argv[i] || '').startsWith('--event=')) {
    cliEvent = String(argv[i]).slice('--event='.length).trim();
  }
}

let output = {};
try {
  const raw = readFileSync(0, 'utf8').trim();
  const payload = raw ? JSON.parse(raw) : {};
  if (cliEvent && payload && typeof payload === 'object' && !payload.hookEventName && !payload.hook_event_name) {
    payload.hookEventName = cliEvent;
  }
  let candidate;
  output = core.evaluateHookPayload(payload, process.env, Date.now(), { onHardWater: value => { candidate = value; } });
  if (candidate) {
    let accepted;
    try { accepted = await settleHardWater(candidate, payload, process.env); } catch { accepted = false; }
    const missed = candidate.endpoint === 'antigravity' && accepted !== true && core.claimAppCompactMiss({
      conversationId: candidate.conversationId, inputStepIndex: candidate.transcript.lastExplicitInput?.stepIndex, env: process.env,
    });
    if (accepted !== undefined || missed) {
      const warning = accepted === undefined ? '' :
        core.highContextWarning(candidate.tokens, 'antigravity', undefined, process.env, accepted);
      const recovery = output.injectSteps?.[0]?.systemMessage.systemMessage;
      output.injectSteps = [{ systemMessage: { systemMessage: [warning, recovery, missed].filter(Boolean).join('\n\n') } }];
    }
  }
} catch {
  // Fail open so a hook hiccup never blocks the conversation.
}
writeSync(1, `${JSON.stringify(output)}\n`);
