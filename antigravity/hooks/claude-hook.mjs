#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  buildResidentPayload, inspectHostTranscript, isClaudeSessionId, isManagedSingleTurnCli,
  resolveClaudeTranscriptPath, resolveHomeDir, sameClaudePath, startClaudeTurn, updateClaudeSessionState,
  updateHighWaterWarning,
} from '../src/core.mjs';

export function runClaudeHook(payload, env = process.env) {
  if (!payload || isManagedSingleTurnCli(env)) return {};
  const { session_id: id, cwd, transcript_path: transcriptPath, hook_event_name: event } = payload;
  if (!isClaudeSessionId(id) || typeof cwd !== 'string' || typeof transcriptPath !== 'string' ||
      !resolveClaudeTranscriptPath({ id, cwd, explicitPath: transcriptPath, env, home: resolveHomeDir(env) })) return {};
  const stage = env.COMPACT_SWITCH_CLAUDE_STAGE;
  const request = env.COMPACT_SWITCH_CLAUDE_RECOVERY_TICKET;
  const nativeProbe = stage === 'compact';
  const transcript = event === 'PreCompact' || event === 'Stop' || event === 'SessionEnd' ? undefined :
    inspectHostTranscript({ host: 'claude', conversationId: id, cwd, explicitPath: transcriptPath, env });

  return updateClaudeSessionState(id, env, state => {
    if (event === 'PreCompact') {
      return state.goal || state.autoGoal || state.keep
        ? 'Preserve the session goal, progress and the next action in the compaction summary.' : undefined;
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
      if (!turn || (event === 'SessionEnd' && !turn.stoppedAt)) return;
      if (event === 'Stop') turn.stoppedAt = Date.now();
      else turn.ended = true;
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
      state.claudeLaunch.turn = startClaudeTurn(prompt);
      if (!prompt.startsWith('/')) state.autoGoal ||= transcript.firstUserRequest || prompt;
    }

    const boundary = transcript.compactBoundary;
    const clean = deliveryMatches && stage === 'clean' && event === 'UserPromptSubmit';
    const recovered = boundary && boundary !== state.lastClaudeRecoveryBoundary &&
      (event === 'UserPromptSubmit' || payload.source === 'compact');
    const promptSubmit = event === 'UserPromptSubmit';
    if (boundary && boundary !== state.lastClaudeHighWaterBoundary) {
      state.lastClaudeHighWaterBoundary = boundary;
      updateHighWaterWarning(state, 0, 'claude');
    }
    const warning = promptSubmit && !state.paused && !/^\s*\/compact\b/i.test(payload.prompt)
      ? updateHighWaterWarning(state, transcript.latestContextTokens, 'claude')
      : '';
    let text;
    if (clean || recovered || (event === 'UserPromptSubmit' && state.armImmediateInject)) {
      text = buildResidentPayload({ ...state, goal: state.goal || state.autoGoal }, env, {
        includeContinuePrompt: false,
      }).text;
      if (text) {
        if (recovered) {
          state.lastClaudeRecoveryBoundary = boundary;
          state.compactionCount += 1;
        }
        if (clean || (deliveryMatches && delivery.boundary === boundary && recovered)) delivery.delivered = true;
        state.armImmediateInject = false;
      }
    }
    const additionalContext = [warning, text].filter(Boolean).join('\n\n');
    return additionalContext ? { hookSpecificOutput: { hookEventName: event, additionalContext } } : {};
  }, { allowReadOnly: event === 'UserPromptSubmit' || event === 'SessionStart' || event === 'PreCompact' }) ?? {};
}

if (process.argv[1] && sameClaudePath(path.resolve(process.argv[1]), fileURLToPath(import.meta.url))) {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'));
    const output = runClaudeHook(input);
    process.stdout.write(typeof output === 'string' ? output : `${JSON.stringify(output)}\n`);
  } catch {
    process.stdout.write('{}\n');
  }
}
