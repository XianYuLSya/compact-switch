#!/usr/bin/env node
// Antigravity SessionStart & PreInvocation lifecycle hook runner for compact-switch.
// Reads JSON payload from stdin and writes JSON result (`{}` or `{ injectSteps: [...] }`) to stdout.
import { evaluateHookPayload } from '../src/core.mjs';

const chunks = [];
process.stdin.on('data', (chunk) => chunks.push(chunk));
process.stdin.on('end', () => {
  try {
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    const payload = raw ? JSON.parse(raw) : {};
    const result = evaluateHookPayload(payload, process.env);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    // Fail-open so a hook hiccup never blocks the user's conversation
    process.stdout.write('{}\n');
  }
});
