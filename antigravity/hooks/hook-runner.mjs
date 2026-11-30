#!/usr/bin/env node
// Antigravity SessionStart & PreInvocation lifecycle hook runner for compact-switch.
// Reads JSON payload from stdin and writes JSON result (`{}` or `{ injectSteps: [...] }`) to stdout.
import { evaluateHookPayload } from '../src/core.mjs';

const argv = process.argv.slice(2);
let cliEvent = '';
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === '--event' && argv[i + 1]) {
    cliEvent = String(argv[++i]).trim();
  } else if (String(argv[i] || '').startsWith('--event=')) {
    cliEvent = String(argv[i]).slice('--event='.length).trim();
  }
}

const chunks = [];
process.stdin.on('data', (chunk) => chunks.push(chunk));
process.stdin.on('end', () => {
  try {
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    const payload = raw ? JSON.parse(raw) : {};
    if (cliEvent && payload && typeof payload === 'object' && !payload.hookEventName && !payload.hook_event_name) {
      payload.hookEventName = cliEvent;
    }
    const result = evaluateHookPayload(payload, process.env);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    // Fail-open so a hook hiccup never blocks the user's conversation
    process.stdout.write('{}\n');
  }
});
