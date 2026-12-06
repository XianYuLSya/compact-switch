import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runCliAutoCompact } from '../bin/cli-auto-compact.mjs';
import { runClaudeHook } from '../hooks/claude-hook.mjs';
import * as core from '../src/core.mjs';
import { createMcpRuntime } from '../src/mcp-runtime.mjs';

const goal = ' 原始目标\n逐字保留 ';
const keep = '  原样\r\n下一步 🧪\n ';
const liveReply = '本会话由交互进程持有，无法代压；请启用 compact-switch@work-workflow 插件';
const queuedReply = '停止后自动压缩续跑';
const fixture = fileURLToPath(new URL('fixtures/claude-cli.mjs', import.meta.url));
const hookFile = fileURLToPath(new URL('../hooks/claude-hook.mjs', import.meta.url));
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};
const exitedPid = () => spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;

function sandbox(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-live-'));
  const home = path.join(base, 'home');
  const cwd = path.join(base, 'cwd');
  fs.mkdirSync(cwd, { recursive: true });
  const env = {
    USERPROFILE: home, HOME: home, COMPACT_SWITCH_CLI_POLL_MS: '5', COMPACT_SWITCH_CLI_MAX_POLLS: '8',
    COMPACT_SWITCH_CLAUDE_EXE: fixture, COMPACT_SWITCH_TEST_CALLS: path.join(base, 'cli.jsonl'),
  };
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
  return { base, home, cwd, env, sessions: path.join(home, '.claude', 'sessions') };
}

// Desktop (and the interactive CLI) register each live process; a print-mode run never does,
// but beside Desktop it inherits the Desktop entrypoint and sees the other sessions' records.
function host(t, live) {
  const box = sandbox(t);
  const id = randomUUID();
  const record = (pid, sessionId) => writeJson(path.join(box.sessions, `${pid}.json`),
    { pid, sessionId, cwd: box.cwd, kind: 'interactive', entrypoint: 'claude-desktop' });
  if (live) record(process.pid, id);
  else {
    record(process.pid, randomUUID());
    record(exitedPid(), id);
  }
  writeJson(path.join(box.home, '.claude', 'settings.json'), { hooks: { Stop: [{ hooks: [
    { type: 'command', command: process.execPath, args: [hookFile] }] }] } });
  Object.assign(box.env, { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_SESSION_ID: id,
    CLAUDE_PID: String(live ? process.pid : process.ppid) });
  return { box, id };
}

function session(box, id) {
  const transcriptPath = core.resolveClaudeTranscriptPath({ id, cwd: box.cwd, env: box.env, home: box.home });
  const args = { host: 'claude', conversationId: id, cwd: box.cwd, transcriptPath, env: box.env };
  const hook = (event, data, onWorker) => runClaudeHook({
    hook_event_name: event, cwd: box.cwd, session_id: id, transcript_path: transcriptPath, ...data,
  }, box.env, { onWorker });
  const append = row => {
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.appendFileSync(transcriptPath, JSON.stringify({
      sessionId: id, cwd: box.cwd, timestamp: new Date().toISOString(), uuid: randomUUID(), ...row,
    }) + '\n');
  };
  const load = () => core.loadSessionState(id, box.env, 'claude');
  const arm = () => {
    const state = load();
    Object.assign(state, { goal, keep });
    const pending = core.armPendingCompactTicket({ host: 'claude', state, transcript: core.inspectHostTranscript(args),
      continuePrompt: '继续第一件事', env: box.env });
    core.saveSessionState(id, state, box.env, 'claude');
    return pending.ticket;
  };
  const endTurn = usage => {
    append({ type: 'assistant', message: { stop_reason: 'end_turn', ...(usage && { usage: { input_tokens: usage } }) } });
    append({ type: 'system', subtype: 'turn_duration', durationMs: 1 });
  };
  hook('SessionStart', { source: 'startup' });
  hook('UserPromptSubmit', { prompt: 'seed' });
  append({ type: 'user', message: { content: 'seed' } });
  return { args, hook, append, load, arm, endTurn };
}

const calls = box => fs.existsSync(box.env.COMPACT_SWITCH_TEST_CALLS)
  ? fs.readFileSync(box.env.COMPACT_SWITCH_TEST_CALLS, 'utf8').trim().split('\n').map(JSON.parse) : [];

test('Claude live-holder detection trusts the session registry before inherited env markers', t => {
  const box = sandbox(t);
  const id = randomUUID();
  const find = env => core.findLiveClaudeSessionHolder({ id, env: { ...box.env, ...env } });
  const record = value => writeJson(path.join(box.sessions, `${process.pid}.json`), value);
  const desktop = { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_SESSION_ID: id, CLAUDE_PID: String(process.pid) };

  // Without a registry only markers bound to this session and a live owner count.
  assert.deepEqual(find(desktop), { pid: process.pid, kind: 'interactive', entrypoint: 'claude-desktop', basis: 'env' });
  assert.equal(find({ ...desktop, CLAUDE_CODE_ENTRYPOINT: 'cli' })?.basis, 'env');
  assert.equal(find({ ...desktop, CLAUDE_CODE_SESSION_ID: randomUUID() }), undefined);
  assert.equal(find({ ...desktop, CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }), undefined);
  assert.equal(find({ ...desktop, CLAUDE_CODE_SESSION_ATTENDED: '0' }), undefined);
  assert.equal(find({ ...desktop, CLAUDE_PID: String(exitedPid()) }), undefined);

  // A registry is authoritative: print mode never registers, whatever it inherited.
  fs.mkdirSync(box.sessions, { recursive: true });
  assert.equal(find(desktop), undefined);
  const stale = exitedPid();
  writeJson(path.join(box.sessions, `${stale}.json`), { pid: stale, sessionId: id, kind: 'interactive' });
  assert.equal(find(desktop), undefined);
  record({ pid: process.pid, sessionId: id, kind: 'interactive', entrypoint: 'cli' });
  assert.deepEqual(find({}), { pid: process.pid, kind: 'interactive', entrypoint: 'cli', basis: 'registry' });
  record({ pid: process.pid, sessionId: id, kind: 'bg' });
  assert.equal(find({})?.kind, 'bg');

  // The owner bound by its own env still holds this session if its record lags or is mid-rewrite.
  record({ pid: process.pid, sessionId: randomUUID(), kind: 'interactive' });
  assert.equal(find({}), undefined);
  assert.equal(find(desktop)?.pid, process.pid);
  fs.writeFileSync(path.join(box.sessions, `${process.pid}.json`), '{"pid":');
  assert.equal(find({}), undefined);
  assert.equal(find(desktop)?.pid, process.pid);
});

for (const live of [true, false]) {
  const name = live ? 'tell a live Desktop session they cannot compact it and to enable the plugin'
    : 'still dispatch a print-mode session beside Desktop';
  test(`Claude hooks ${name}`, t => {
    const { box, id } = host(t, live);
    const a = session(box, id);
    a.endTurn(210000);
    const prompt = a.hook('UserPromptSubmit', { prompt: 'next' }).hookSpecificOutput.additionalContext;
    assert.match(prompt, live ? new RegExp(`^上下文超线（[^）]+）：${liveReply}。$`) : /本轮结束自动压缩/);
    if (live) assert.doesNotMatch(prompt, /compact_switch_compact/);
    assert.equal(a.load().pendingCompact?.workerState, live ? undefined : 'deferred');
    a.append({ type: 'user', message: { content: 'next' } });
    a.endTurn(210000);
    const workers = [];
    assert.deepEqual(a.hook('Stop', {}, worker => workers.push(worker)), {});
    const pending = a.load().pendingCompact;
    assert.ok(a.load().claudeLaunch.turn.stoppedAt);
    if (live) {
      assert.deepEqual(workers, []);
      assert.equal(pending, undefined);
    } else {
      assert.deepEqual(workers.map(worker => worker.ticket), [pending.ticket]);
      assert.equal(pending.workerState, 'starting');
    }
  });

  test(`Claude MCP compact ${live ? 'names the fault and the fix in a live Desktop session' : 'still queues a print-mode session beside Desktop'}`, async t => {
    const { box, id } = host(t, live);
    Object.assign(box.env, { COMPACT_SWITCH_TEST_NATIVE: '1', COMPACT_SWITCH_CLI_POLL_MS: '20',
      COMPACT_SWITCH_CLI_MAX_POLLS: '200' });
    const a = session(box, id);
    const runtime = createMcpRuntime(core, { argv: ['--host', 'claude'], cwd: box.cwd, env: box.env });
    const result = await runtime.handleToolCall('compact_switch_compact', { goal, keep });
    assert.deepEqual(result.content, [{ type: 'text', text: live ? liveReply : queuedReply }]);
    assert.equal(result.structuredContent.conversationId, id);
    assert.equal(result.structuredContent.cliDaemonSpawned, !live);
    assert.equal(a.load().goal, goal);
    assert.equal(a.load().keep, keep);
    if (live) {
      assert.equal(result.structuredContent.ticket, undefined);
      assert.equal(a.load().pendingCompact, undefined);
      assert.deepEqual(await runtime.handleToolCall('compact_switch_compact', {}, { method: 'tools/call' }),
        { content: [{ type: 'text', text: liveReply }] });
    }
    a.append({ type: 'assistant', message: { stop_reason: 'end_turn' } });
    a.hook('Stop');
    a.append({ type: 'system', subtype: 'turn_duration', durationMs: 1 });
    if (live) {
      assert.equal(a.load().pendingCompact, undefined);
      assert.deepEqual(calls(box), []);
      return;
    }
    const deadline = Date.now() + 8000;
    while (!a.load().pendingCompact.reportStatus && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const finished = a.load().pendingCompact;
    assert.equal(finished.reportStatus, 'cli_claude_resume_continued', finished.reportDetail ?? 'No worker report');
    assert.deepEqual(calls(box).map(call => call.stage), ['compact', 'resume']);
    assert.deepEqual(calls(box)[0].argv.slice(0, 2), ['--resume', id]);
  });

  test(`Claude MCP status ${live ? 'warns a live Desktop session with the fault and the fix' : 'still asks a print-mode session to compact'}`, async t => {
    const { box, id } = host(t, live);
    session(box, id).endTurn(210000);
    const runtime = createMcpRuntime(core, { argv: ['--host', 'claude'], cwd: box.cwd, env: box.env });
    const text = (await runtime.handleToolCall('compact_switch_status', {})).content[0].text;
    if (live) {
      assert.match(text, new RegExp(`^上下文超线（[^）]+）：${liveReply}。`));
      assert.doesNotMatch(text, /compact_switch_compact/);
    } else {
      assert.match(text, /自调 compact_switch_compact/);
    }
  });
}

test('Claude daemon never launches claude.exe while a live interactive process holds the session', async t => {
  for (const moment of ['before compaction', 'opened during compaction']) await t.test(moment, async () => {
    const { box, id } = host(t, moment === 'before compaction');
    if (moment === 'opened during compaction') {
      // The interactive owner appears while /compact runs; the continuation must not follow it.
      const opener = path.join(box.base, 'desktop-opens.mjs');
      fs.writeFileSync(opener, [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "const file = path.join(process.env.USERPROFILE, '.claude', 'sessions', `${process.ppid}.json`);",
        "fs.writeFileSync(file, JSON.stringify({ pid: process.ppid, sessionId: process.argv[3], kind: 'interactive' }));",
        `await import(${JSON.stringify(pathToFileURL(fixture).href)});`,
      ].join('\n'));
      Object.assign(box.env, { COMPACT_SWITCH_CLAUDE_EXE: opener, COMPACT_SWITCH_TEST_NATIVE: '1' });
    }
    const a = session(box, id);
    const ticket = a.arm();
    a.endTurn();
    a.hook('Stop');
    assert.deepEqual(await runCliAutoCompact({ ...a.args, id, ticket }), { ok: false, reason: 'live_session' });
    assert.deepEqual(calls(box).map(call => call.stage), moment === 'before compaction' ? [] : ['compact']);
    const state = a.load();
    assert.equal(state.pendingCompact.reportStatus, 'cli_claude_error');
    assert.equal(state.pendingCompact.reportDetail, 'live_session');
    assert.equal(core.hasDispatchedCompact(state, core.inspectHostTranscript(a.args), box.env), false);
  });
});
