#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  armPendingCompactTicket, bindClaudeTurnInput, buildResidentPayload, claimCompactionReminder, compactExecutableAvailable, contextWatermark,
  hasDispatchedCompact, highContextWarning, inspectHostTranscript, isClaudeSessionId, isManagedSingleTurnCli,
  recordConfirmedCompactions, resolveClaudeExecutable, resolveClaudeTranscriptPath, resolveHomeDir, reusableCompactTicket,
  sameClaudePath, settleCompactWorker, startClaudeTurn, updateClaudeSessionState,
  updateHighWaterWarning,
} from '../src/core.mjs';
import { spawnDetachedCliAutoCompact } from '../src/mcp-runtime.mjs';

const hookFile = fileURLToPath(import.meta.url);

function hasStopHook(env) {
  try {
    const config = env.CLAUDE_CONFIG_DIR || path.join(resolveHomeDir(env), '.claude');
    const settings = JSON.parse(readFileSync(path.join(config, 'settings.json'), 'utf8').replace(/^\uFEFF/, ''));
    return !settings.disableAllHooks && settings.hooks?.Stop?.some(group => !group.matcher && group.hooks?.some(hook =>
      hook.type === 'command' && sameClaudePath(hook.args?.[0], hookFile) && compactExecutableAvailable(hook.command, env)));
  } catch { return false; }
}

function boundTrace(id, cwd, transcriptPath, env) {
  const expected = resolveClaudeTranscriptPath({ id, cwd, env, home: resolveHomeDir(env) });
  try { return sameClaudePath(expected, transcriptPath) && sameClaudePath(realpathSync(expected), expected); }
  catch { return false; }
}

export function runClaudeHook(payload, env = process.env, { onWorker } = {}) {
  if (!payload || isManagedSingleTurnCli(env)) return {};
  const { session_id: id, cwd, transcript_path: transcriptPath, hook_event_name: event } = payload;
  if (!isClaudeSessionId(id) || typeof cwd !== 'string' || typeof transcriptPath !== 'string' ||
      !resolveClaudeTranscriptPath({ id, cwd, explicitPath: transcriptPath, env, home: resolveHomeDir(env) })) return {};
  const stage = env.COMPACT_SWITCH_CLAUDE_STAGE;
  const request = env.COMPACT_SWITCH_CLAUDE_RECOVERY_TICKET;
  const nativeProbe = stage === 'compact';
  const transcript = event === 'PreCompact' ? undefined :
    inspectHostTranscript({ host: 'claude', conversationId: id, cwd, explicitPath: transcriptPath, env });
  const hard = transcript && contextWatermark(transcript.latestContextTokens, 'claude', undefined, env).hard;
  const canQueue = !stage && env.COMPACT_SWITCH_DISABLE_CLI_DAEMON !== '1' &&
    (event === 'Stop' || event === 'SessionEnd' || hard && hasStopHook(env)) && boundTrace(id, cwd, transcriptPath, env) &&
    compactExecutableAvailable(resolveClaudeExecutable(env), env);
  let worker;

  const result = updateClaudeSessionState(id, env, (state, { writable }) => {
    if (event === 'PreCompact') {
      return state.goal || state.autoGoal || state.keep || state.constraints?.length
        ? 'Preserve the session goal, user constraints, progress and the next action in the compaction summary.' : undefined;
    }
    if (nativeProbe) return;

    const matchesLaunch = sameClaudePath(state.claudeLaunch?.cwd, cwd) &&
      sameClaudePath(state.claudeLaunch?.transcriptPath, transcriptPath);
    if (event === 'Stop' || event === 'SessionEnd') {
      const turn = matchesLaunch && state.claudeLaunch.turn;
      if (turn && event === 'SessionEnd' && ['clear', 'resume', 'logout'].includes(payload.reason)) {
        state.claudeLaunch.closed = true;
        state.claudeLaunch.turn = { id: randomUUID() };
        return {};
      }
      if (!turn) return;
      if (payload.stop_hook_active === true || stage || state.claudeLaunch.closed) return;
      const input = bindClaudeTurnInput(turn, transcript);
      if (!input || transcript.lastCancelledStepIndex > input.stepIndex ||
          transcript.lastCompactStepIndex > (turn.compactStep ?? -1)) return;
      const stopped = event === 'Stop';
      const observedAt = stopped ? Date.now() : turn.stoppedAt ||
        (turn.stopObservation?.stepIndex === input.stepIndex && turn.stopObservation?.id === input.id &&
          turn.stopObservation.at);
      if (!observedAt) return;
      const ended = transcript.lastAssistant?.stepIndex > input.stepIndex || transcript.terminalStepIndex > input.stepIndex;
      if (!ended) {
        if (!stopped) return;
        // A waiter can claim the slot now, with no authority to dispatch until the tail is visible.
        turn.stopObservation ??= { stepIndex: input.stepIndex, id: input.id, at: observedAt,
          observedThrough: transcript.lastStepIndex };
      } else {
        turn.inputStepIndex = input.stepIndex;
        turn.stoppedAt ||= observedAt;
        if (!stopped) turn.ended = true;
        delete turn.stopObservation;
      }
      if (!canQueue || !onWorker || !writable || turn.noAutomaticCompact || state.paused || turn.workerClaimed) return {};
      const pending = reusableCompactTicket(state, { ...transcript, activeTurnId: turn.id, claudeTurn: turn }, env);
      if (!pending && !hard) return {};
      if (pending && (pending.consumedAt || pending.workerState !== 'deferred')) return {};
      if (!pending && (!(transcript.lastTokenStepIndex > input.stepIndex) ||
        hasDispatchedCompact(state, transcript, env))) return {};
      state.keep ??= '';
      const claimed = pending ?? armPendingCompactTicket({ host: 'claude', state, transcript: {
        ...transcript, activeTurnId: turn.id, claudeTurn: turn,
      }, env, automatic: true, automaticTurn: turn.id });
      turn.workerClaimed = true;
      claimed.workerState = 'starting';
      worker = claimed.ticket;
      return {};
    }

    if (event !== 'SessionStart' && event !== 'UserPromptSubmit') return;
    if (state.claudeLaunch && !matchesLaunch) return;
    state.claudeLaunch ||= { cwd, transcriptPath };
    if (event === 'SessionStart') delete state.claudeLaunch.closed;
    const delivery = state.claudeDelivery;
    const deliveryMatches = delivery && !delivery.delivered && request === delivery.ticket &&
      stage === delivery.stage && sameClaudePath(delivery.cwd, cwd);

    if (event === 'UserPromptSubmit') {
      const prompt = payload.prompt;
      if (typeof prompt !== 'string' || !prompt.trim()) return {};
      const previous = state.claudeLaunch.turn;
      const turn = startClaudeTurn(prompt);
      const input = transcript.lastClaudeInput;
      const flushedInput = input?.signature === turn.promptSignature &&
        input.stepIndex > (previous?.inputStepIndex ?? previous?.beforeInputStep ?? -1) &&
        transcript.lastClaudeAssistantStepIndex === undefined && transcript.terminalStepIndex < input.stepIndex &&
        !bindClaudeTurnInput(previous, transcript);
      state.claudeLaunch.turn = { ...turn, beforeInputStep: input?.stepIndex ?? -1,
        ...(flushedInput && { inputStepIndex: input.stepIndex }), compactStep: transcript.lastCompactStepIndex,
        noAutomaticCompact: Boolean(stage) || /^\s*\//.test(prompt) };
      if (!prompt.startsWith('/')) state.autoGoal ||= transcript.firstUserRequest || prompt;
    }

    const boundary = transcript.compactBoundary;
    const clean = deliveryMatches && stage === 'clean' && event === 'UserPromptSubmit';
    const historicalBoundary = boundary && transcript.lastCompletedClaudeInputStepIndex > transcript.lastCompactStepIndex;
    if (historicalBoundary) state.lastClaudeRecoveryBoundary = boundary;
    const recovered = boundary && boundary !== state.lastClaudeRecoveryBoundary &&
      (event === 'UserPromptSubmit' || payload.source === 'compact');
    const promptSubmit = event === 'UserPromptSubmit';
    if (boundary && boundary !== state.lastClaudeHighWaterBoundary) {
      state.lastClaudeHighWaterBoundary = boundary;
      updateHighWaterWarning(state, 0, 'claude');
    }
    const turn = state.claudeLaunch.turn;
    const warning = promptSubmit && !stage && !state.paused && !turn.noAutomaticCompact
      ? updateHighWaterWarning(state, transcript.latestContextTokens, 'claude', undefined, env)
      : '';
    let accepted = false;
    if (promptSubmit && hard && canQueue && writable && !state.paused && !turn.noAutomaticCompact && transcript.validSession &&
      !hasDispatchedCompact(state, transcript, env)) {
      state.keep ??= '';
      const pending = armPendingCompactTicket({ host: 'claude', state, transcript: { ...transcript, activeTurnId: turn.id, claudeTurn: turn },
        env, automatic: true, automaticTurn: turn.id });
      pending.workerState = 'deferred';
      accepted = true;
    }
    recordConfirmedCompactions(state, transcript.confirmedCheckpoints);
    let text;
    let reminder;
    if (clean || recovered || (event === 'UserPromptSubmit' && state.armImmediateInject)) {
      const recovery = deliveryMatches && delivery.snapshot ? delivery.snapshot : state;
      text = buildResidentPayload({ ...recovery, goal: recovery.goal || recovery.autoGoal }, env, {
        includeContinuePrompt: false, workspaceRoot: cwd,
      }).text;
      if (recovered) {
        state.lastClaudeRecoveryBoundary = boundary;
        state.compactionCount += 1;
        reminder = claimCompactionReminder(state, { id: boundary });
      }
      if (text || clean) {
        if (clean || (deliveryMatches && delivery.boundary === boundary && recovered)) delivery.delivered = true;
        state.armImmediateInject = false;
      }
    }
    const additionalContext = [accepted ? highContextWarning(transcript.latestContextTokens, 'claude', undefined, env, true) : warning,
      text, reminder].filter(Boolean).join('\n\n');
    return additionalContext ? { hookSpecificOutput: { hookEventName: event, additionalContext } } : {};
  }, { allowReadOnly: event === 'UserPromptSubmit' || event === 'SessionStart' || event === 'PreCompact' }) ?? {};
  if (worker) onWorker({ host: 'claude', convId: id, ticket: worker, cwd, env, transcriptPath });
  return result;
}

if (process.argv[1] && sameClaudePath(path.resolve(process.argv[1]), fileURLToPath(import.meta.url))) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'));
    let worker;
    const output = runClaudeHook(input, process.env, { onWorker: value => { worker = value; } });
    if (worker) {
      const spawned = await spawnDetachedCliAutoCompact(worker);
      settleCompactWorker(worker.convId, worker.ticket, spawned, worker.env, 'claude');
    }
    process.stdout.write(typeof output === 'string' ? output : `${JSON.stringify(output)}\n`);
  } catch {
    process.stdout.write('{}\n');
  }
}
