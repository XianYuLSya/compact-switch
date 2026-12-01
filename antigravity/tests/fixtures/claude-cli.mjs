import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { runClaudeHook } from '../../hooks/claude-hook.mjs';
import { resolveClaudeTranscriptPath } from '../../src/core.mjs';

const argv = process.argv.slice(2);
const stage = process.env.COMPACT_SWITCH_CLAUDE_STAGE;
const id = argv[1];
const cwd = process.cwd();
const file = resolveClaudeTranscriptPath({ id, cwd, home: process.env.USERPROFILE, env: process.env });
const hook = (event, data) => runClaudeHook({
  hook_event_name: event, cwd, session_id: id, transcript_path: file, ...data,
});

if (stage === 'compact') {
  if (process.env.COMPACT_SWITCH_TEST_NATIVE === '1') {
    fs.appendFileSync(file, JSON.stringify({
      type: 'system', subtype: 'compact_boundary', uuid: randomUUID(), sessionId: id, cwd,
      timestamp: new Date().toISOString(), compactMetadata: { trigger: 'manual', preTokens: 90 },
    }) + '\n');
    if (hook('SessionStart', { source: 'compact' }).hookSpecificOutput) throw new Error('Injected into compact probe');
  }
  fs.appendFileSync(process.env.COMPACT_SWITCH_TEST_CALLS, JSON.stringify({ stage, argv, cwd }) + '\n');
  process.stdout.write(JSON.stringify({ type: 'result', session_id: id, local_command: 'compact' }));
} else {
  hook('SessionStart', { source: stage === 'clean' ? 'startup' : 'resume' });
  const prompt = argv.at(-1);
  const injected = hook('UserPromptSubmit', { prompt }).hookSpecificOutput?.additionalContext;
  const repeated = hook('UserPromptSubmit', { prompt }).hookSpecificOutput?.additionalContext;
  fs.appendFileSync(process.env.COMPACT_SWITCH_TEST_CALLS,
    JSON.stringify({ stage, argv, cwd, injected, repeated }) + '\n');
  process.stdout.write(JSON.stringify({ type: 'result', session_id: id, is_error: false }));
}
