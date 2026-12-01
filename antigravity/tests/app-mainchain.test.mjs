import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';
import * as core from '../src/core.mjs';
import { installAntigravityAppPlugin } from '../install.mjs';

const queued = '已排队，请结束本轮回复。';
const unavailable = '自动压缩暂不可用，先别结束本轮，继续干活，稍后再调';
const idle = 'RUN_STATE_IDLE';
const running = 'RUN_STATE_RUNNING';
const owned = 'native-a';
const keep = '  第一行 😀\r\n\t第二行  ';
const continuePrompt = '  继续\n  检查 😀  ';
const goal = '  总目标  ';
const timing = {
  pollMs: 8, maxPollMs: 25, unavailablePollMs: 65,
  quietMs: 10, compactWindowMs: 100, resumeBackoffsMs: [140, 180, 230],
};
const rpc = (statusCode) => Object.assign(new Error('fake RPC failure'), { statusCode });
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const request = id => ({ params: { _meta: { 'antigravity.google/conversation_id': id } } });
const ui = { clientSupportsMcpUi: true };

async function until(check, timeout = 4500) {
  const deadline = Date.now() + timeout;
  let value;
  while (!(value = check()) && Date.now() < deadline) await sleep(10);
  assert.ok(value, 'Expected condition before timeout');
  return value;
}

async function fixture(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-app-'));
  const closers = [];
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });
  const env = { HOME: homeDir, USERPROFILE: homeDir };
  const installed = installAntigravityAppPlugin({ homeDir, nodeExec: process.execPath });
  const load = rel => import(pathToFileURL(path.join(installed.targetRoot, rel)).href);
  const { createMcpRuntime } = await load('src/mcp-runtime.mjs');
  const { startAppAutoCompactWorker } = await load('bin/app-auto-compact.mjs');
  const runtime = createMcpRuntime(core, {
    env, argv: [], cwd: homeDir, appTiming: { warmMs: 100, coldMs: 500, readMs: 8 },
  });
  const config = path.join(homeDir, '.gemini', 'config', 'config.json');
  const directory = core.appCompactDirectory(env);
  const hostFile = path.join(directory, 'host.json');
  const disable = () => fs.writeFileSync(config, JSON.stringify({
    sidecars: { 'compact-switch/app-auto-compact': { enabled: false } },
  }));
  const logs = new Map();
  const add = (id, event) => {
    const file = path.join(homeDir, '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const step_index = (logs.get(id) ?? -1) + 1;
    logs.set(id, step_index);
    fs.appendFileSync(file, JSON.stringify({ step_index, conversation_id: id, created_at: Date.now(), ...event }) + '\n');
    return step_index;
  };
  const user = (id, content) => add(id, { source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content });
  const model = (id, pending = false) => add(id, {
    source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
    ...(pending ? { tool_calls: [{ name: 'compact_switch_compact' }] } : {}),
  });
  const checkpoint = id => add(id, { source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE' });
  const seed = id => { user(id, '初始任务'); model(id, true); };
  const job = (conversationId = owned) => core.readAppCompactJob({ conversationId, env });
  const compact = (conversationId, fields = {}) => runtime.handleToolCall('compact_switch_compact',
    { keep, continuePrompt, goal, ...fields }, request(conversationId), ui);
  const start = dependencies => {
    const worker = startAppAutoCompactWorker({ env, dependencies: { isHost: () => true, timing, ...dependencies } });
    if (worker.started) closers.push(worker.close);
    return worker;
  };
  const status = id => runtime.handleToolCall('compact_switch_status', {}, request(id), ui).then(r => r.content[0].text);
  return { homeDir, env, installed, runtime, start, startAppAutoCompactWorker, hostFile, config, disable,
    add, user, model, checkpoint, seed, job, compact, status, closers };
}

test('App-only installation and static card preserve the exact gate and legacy card', async t => {
  const f = await fixture(t);
  const manifest = read(f.installed.manifestPath);
  assert.ok(path.isAbsolute(manifest.command));
  assert.equal(manifest.command, fs.realpathSync(process.execPath));
  assert.deepEqual(manifest.args, [path.join(f.installed.targetRoot, 'bin', 'app-auto-compact.mjs')]);
  assert.equal(manifest.restart_policy, 'on-failure');
  assert.equal(read(f.config).sidecars['compact-switch/app-auto-compact'].enabled, true);
  for (const item of ['.local', '.codex', '.agents']) assert.equal(fs.existsSync(path.join(f.homeDir, item)), false);
  assert.equal(f.startAppAutoCompactWorker({ env: f.env }).reason, 'missing_host_environment');
  assert.equal(fs.existsSync(f.hostFile), false);
  const initialStatus = await f.status(owned);
  assert.match(initialStatus, /unconfirmed/);
  assert.equal((await f.runtime.handleToolCall('compact_switch_compact', { keep, conversationId: owned }, undefined, ui))
    .content[0].text, unavailable);
  assert.equal(f.job(), undefined);
  const html = fs.readFileSync(path.join(f.installed.targetRoot, 'ui', 'compact-card.html'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]));
  const card = html.slice(html.indexOf('card.ontoolresult ='), html.indexOf('card.ontoolcancelled ='));
  assert.match(card, /app_auto_compact[\s\S]*已排队，请结束本轮回复。[\s\S]*先别结束本轮，继续干活，稍后再调[\s\S]*manual_compact_copy/);
});

test('cold requests coalesce one manifest revision; disabled and auth denial refuse hot reload', async t => {
  const f = await fixture(t);
  const before = read(f.installed.manifestPath);
  const denied = 'native-denied';
  f.seed(owned);
  f.seed(denied);
  const cold = [f.compact(owned), f.compact(denied)];
  const coldTicket = f.job().ticket;
  await until(() => read(f.installed.manifestPath).env.COMPACT_SWITCH_SIDECAR_REV !== before.env.COMPACT_SWITCH_SIDECAR_REV);
  const change = read(f.installed.manifestPath);
  const configBefore = fs.readFileSync(f.config, 'utf8');
  const worker = f.start({ getConversation: async ({ conversationId }) => {
    if (conversationId === denied) throw rpc(403);
    return { id: conversationId, state: { runState: running } };
  } });
  const [a, b] = await Promise.all(cold);
  assert.equal(a.content[0].text, queued);
  assert.equal(b.content[0].text, unavailable);
  assert.equal(b.structuredContent.reason, 'permission_denied');
  assert.deepEqual({ ...change, env: before.env }, before);
  assert.deepEqual(read(f.installed.manifestPath), change);
  assert.equal(f.job().ticket, coldTicket);
  assert.equal(f.job().acceptedInstanceId, worker.owner.instanceId);
  assert.equal((await f.compact(owned)).content[0].text, queued);
  const deniedTicket = f.job(denied).ticket;
  assert.equal((await f.compact(denied)).structuredContent.reason, 'permission_denied');
  assert.equal(f.job(denied).ticket, deniedTicket);
  assert.equal(f.job().ticket, coldTicket);
  assert.equal(fs.readFileSync(f.config, 'utf8'), configBefore);
  assert.match(await f.status(owned), /observed.*等待本轮结束/);
  const hostBefore = fs.readFileSync(f.hostFile, 'utf8');
  installAntigravityAppPlugin({ homeDir: f.homeDir, nodeExec: process.execPath });
  assert.equal(fs.readFileSync(f.hostFile, 'utf8'), hostBefore);
  f.disable();
  const configDisabled = fs.readFileSync(f.config, 'utf8');
  assert.equal((await f.compact(owned)).structuredContent.reason, 'disabled');
  assert.equal(f.start({}).reason, 'disabled');
  assert.equal(fs.readFileSync(f.config, 'utf8'), configDisabled);
  assert.deepEqual(read(f.installed.manifestPath), change);
  await worker.close();
  assert.deepEqual(read(f.hostFile), { ...JSON.parse(hostBefore), instanceId: null, pid: null });
  assert.match(await f.status(owned), /observed.*禁用/);
});

test('a historical handshake with a dead PID retains support without acknowledging a request', async t => {
  const f = await fixture(t);
  f.seed(owned);
  const stopped = spawn(fs.realpathSync(process.execPath), ['--version'], {
    cwd: f.homeDir, env: { ...process.env, ...f.env }, stdio: 'ignore', windowsHide: true,
  });
  await once(stopped, 'exit');
  fs.mkdirSync(path.dirname(f.hostFile), { recursive: true });
  core.writeJsonAtomically(f.hostFile, {
    version: 1, support: 'observed', basis: 'host_handshake',
    observedAt: new Date().toISOString(), instanceId: 'previous-instance', pid: stopped.pid,
  });
  const before = read(f.installed.manifestPath);
  const cold = await f.compact(owned);
  assert.equal(cold.content[0].text, unavailable);
  assert.equal(cold.structuredContent.reason, 'executor_not_ready');
  assert.notEqual(read(f.installed.manifestPath).env.COMPACT_SWITCH_SIDECAR_REV, before.env.COMPACT_SWITCH_SIDECAR_REV);
  const ticket = f.job().ticket;
  assert.equal(f.job().acceptedAtMs, undefined);
  assert.match(await f.status(owned), /observed.*待接单.*先别结束本轮/);
  const worker = f.start({ getConversation: async () => ({ id: owned, state: { runState: running } }) });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  assert.equal(f.job().ticket, ticket);
  assert.equal(f.job().acceptedInstanceId, worker.owner.instanceId);
});

test('exclusive native target waits for terminal and checkpoint plus IDLE, then restores exact bytes once', async t => {
  const f = await fixture(t);
  const other = 'native-b';
  const states = new Map([[owned, running], [other, running]]);
  const compactCalls = [];
  const resumeCalls = [];
  const run = id => async ({ conversationId }) => {
    if (id !== conversationId) throw rpc(404);
    return { id, state: { runState: states.get(id) } };
  };
  const sendCompact = async ({ conversationId }) => {
    compactCalls.push(conversationId);
    f.user(conversationId, '/compact');
    states.set(conversationId, running);
    return { status: 'ok' };
  };
  const sendResume = async ({ conversationId, purpose }) => {
    const job = f.job(conversationId);
    const text = core.appCompactResumeText({ opRef: job.opRef, purpose });
    resumeCalls.push(conversationId);
    f.user(conversationId, text);
    return { status: 'ok' };
  };
  f.seed(owned);
  f.seed(other);
  const first = f.start({ getConversation: run(owned), sendCompact, sendResume });
  const second = f.start({ getConversation: run(other), sendCompact, sendResume });
  f.env.ANTIGRAVITY_CONVERSATION_ID = other;
  const results = await Promise.all([
    f.runtime.handleToolCall('compact_switch_compact', { keep, continuePrompt, goal, conversationId: other }, request(owned)),
    f.compact(other, { keep: '隔离另一个窗口' }),
  ]);
  assert.deepEqual(results.map(r => r.content[0].text), [queued, queued]);
  assert.equal(f.job().owner.instanceId, first.owner.instanceId);
  assert.equal(f.job(other).owner.instanceId, second.owner.instanceId);
  assert.equal(f.job().state.keep, keep);
  assert.equal(f.job().state.continuePrompt, continuePrompt);
  assert.equal(f.job().state.goal, goal);
  assert.equal(f.job(other).state.keep, '隔离另一个窗口');
  const pending = core.loadSessionState(owned, f.env).pendingCompact;
  assert.equal(pending.armedAtStepIndex, 1);
  assert.equal(pending.armedAtCompactStepIndex, -1);
  assert.equal(await f.runtime.handleToolCall('compact_switch_consume_ticket', {
    ticket: f.job().ticket, action: 'poll_and_consume', force: true, conversationId: owned,
  }).then(r => r.structuredContent.status), 'already_consumed');
  states.set(owned, idle);
  const unrelatedCheckpoint = f.checkpoint(owned);
  await until(() => f.job().reason === 'waiting_for_final_response');
  assert.deepEqual(compactCalls, []);
  f.model(owned);
  await until(() => compactCalls.length === 1);
  const realCheckpoint = f.checkpoint(owned);
  assert.ok(realCheckpoint > unrelatedCheckpoint);
  await until(() => f.job().reason === 'waiting_for_idle');
  assert.deepEqual(resumeCalls, []);
  states.set(owned, idle);
  await until(() => resumeCalls.length === 1);
  const payload = { conversation_id: owned, lastUserInput: core.appCompactResumeText({ opRef: f.job().opRef }) };
  const hook = core.evaluateHookPayload(payload, f.env);
  const injection = hook.injectSteps[0].systemMessage.systemMessage;
  for (const value of [keep, continuePrompt, goal]) assert.equal(injection.split(value).length - 1, 1);
  assert.deepEqual(core.evaluateHookPayload(payload, f.env), {});
  await until(() => f.job().reason === 'waiting_for_new_turn');
  assert.equal(f.job().finishedAtMs, undefined);
  f.model(owned);
  await until(() => f.job().phase === 'completed');
  await sleep(90);
  assert.deepEqual(compactCalls, [owned]);
  assert.deepEqual(resumeCalls, [owned]);
  assert.equal(f.job().checkpointStepIndex, realCheckpoint);
  assert.equal(f.job(other).finishedAtMs, undefined);
});

test('late resume receipt after a lost response never sends twice, and user intervention cancels a replacement ticket', async t => {
  const f = await fixture(t);
  f.seed(owned);
  let sends = 0;
  const worker = f.start({
    timing: { ...timing, resumeBackoffsMs: [1000, 1200, 1500] },
    getConversation: async () => ({ id: owned, state: { runState: idle } }),
    sendCompact: async () => { f.user(owned, '/compact'); f.checkpoint(owned); return { status: 'ok' }; },
    sendResume: async () => { sends++; throw Object.assign(new Error('lost reply'), { code: 'ECONNRESET' }); },
  });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  const old = f.job().ticket;
  f.model(owned);
  await until(() => f.job().reason === 'resume_delivery_unconfirmed');
  await sleep(45);
  assert.equal(sends, 1);
  f.user(owned, core.appCompactResumeText({ opRef: f.job().opRef }));
  await until(() => f.job().reason === 'waiting_for_new_turn');
  f.model(owned);
  await until(() => f.job().phase === 'completed');
  assert.equal(sends, 1);
  assert.equal((await f.compact(owned, { keep: '更新的任务' })).content[0].text, queued);
  assert.notEqual(f.job().ticket, old);
  f.user(owned, '真实用户插话');
  f.model(owned);
  await until(() => f.job().phase === 'cancelled');
  assert.equal(f.job().reason, 'user_intervened');
  assert.equal(f.job().owner.instanceId, worker.owner.instanceId);
});

test('ambiguous or stagnant resume retries reuse one operation reference and eventually progress', async t => {
  await t.test('lost delivery can retry, an active turn stops further sends', async t => {
    const f = await fixture(t);
    f.seed(owned);
    const messages = [];
    let runState = idle;
    let failedReads = false;
    f.start({
      timing: { ...timing, resumeBackoffsMs: [45, 65, 85] },
      getConversation: async () => {
        if (failedReads) throw rpc(500);
        return { id: owned, state: { runState } };
      },
      sendCompact: async () => { f.user(owned, '/compact'); f.checkpoint(owned); return { status: 'ok' }; },
      sendResume: async ({ purpose }) => {
        const text = core.appCompactResumeText({ opRef: f.job().opRef, purpose });
        messages.push(text);
        if (messages.length === 1) {
          failedReads = true;
          throw Object.assign(new Error('lost reply'), { code: 'ECONNRESET' });
        }
        f.user(owned, text);
        runState = running;
        return { status: 'ok' };
      },
    });
    assert.equal((await f.compact(owned)).content[0].text, queued);
    f.model(owned);
    await until(() => f.job().reason === 'waiting_for_host');
    await sleep(110);
    assert.equal(messages.length, 1);
    failedReads = false;
    await until(() => f.job().phase === 'completed');
    assert.equal(messages.length, 2);
    assert.equal(new Set(messages).size, 1);
    assert.equal(f.job().resumeAttempt.count, 2);
  });

  await t.test('a submitted USER_INPUT with no model eventually falls back', async t => {
    const f = await fixture(t);
    f.seed(owned);
    const messages = [];
    let handovers = 0;
    f.start({
      timing: { ...timing, resumeBackoffsMs: [45, 65, 85] },
      getConversation: async () => ({ id: owned, state: { runState: idle } }),
      sendCompact: async () => { f.user(owned, '/compact'); f.checkpoint(owned); return { status: 'ok' }; },
      sendResume: async ({ purpose }) => {
        const text = core.appCompactResumeText({ opRef: f.job().opRef, purpose });
        messages.push(text);
        f.user(owned, text);
        return { status: 'ok' };
      },
      resumeInNewConversation: async () => {
        handovers++;
        return { status: 'waiting', reason: 'test_waiting' };
      },
    });
    assert.equal((await f.compact(owned)).content[0].text, queued);
    f.model(owned);
    await until(() => f.job().reason === 'test_waiting');
    assert.equal(messages.length, 4);
    assert.equal(new Set(messages).size, 1);
    assert.equal(f.job().resumeAttempt.count, 4);
    assert.equal(handovers, 1);
    f.user(owned, '用户已接手');
    await until(() => f.job().phase === 'cancelled');
    assert.equal(messages.length, 4);
    assert.equal(handovers, 1);
  });
});

test('two proven compact misses call the frozen handover once; transient read failure never counts as one', async t => {
  const f = await fixture(t);
  f.seed(owned);
  let sends = 0;
  let handovers = 0;
  let readsFail = false;
  f.start({
    getConversation: async () => {
      if (readsFail) throw rpc(500);
      return { id: owned, state: { runState: idle } };
    },
    sendCompact: async () => { sends++; readsFail = sends === 1; return { status: 'ok' }; },
    resumeInNewConversation: async ({ conversationId, ticket, state, evidence, env }) => {
      handovers++;
      assert.equal(conversationId, owned);
      assert.equal(ticket, f.job().ticket);
      assert.equal(state.keep, keep);
      assert.equal(evidence.conversation.id, owned);
      const key = { conversationId, ticket, owner: evidence.owner, env };
      core.updateAppCompactJob({ ...key, update: () => ({ createIntent: { opRef: f.job().opRef, stage: 'submitted' } }) });
      assert.equal(core.bindAppHandoverTarget({ ...key, newConversationId: 'next-native' }).status, 'ok');
      return { status: 'completed', newConversationId: 'next-native' };
    },
  });
  await f.compact(owned);
  f.model(owned);
  await until(() => f.job().reason === 'waiting_for_host');
  await sleep(170);
  assert.equal(sends, 1);
  assert.equal(handovers, 0);
  readsFail = false;
  await until(() => f.job().phase === 'completed');
  assert.equal(sends, 2);
  assert.equal(handovers, 1);
  assert.equal(f.job().newConversationId, 'next-native');
});

test('source model rejection wakes the original context once and retains the recoverable work order', async t => {
  const f = await fixture(t);
  f.seed(owned);
  const wakes = [];
  let handovers = 0;
  f.start({
    getConversation: async () => ({ id: owned, state: { runState: idle } }),
    sendCompact: async () => ({ status: 'ok' }),
    resumeInNewConversation: async () => {
      handovers++;
      return { status: 'waiting', reason: 'source_model_unavailable' };
    },
    sendResume: async ({ purpose }) => {
      wakes.push(purpose);
      f.user(owned, core.appCompactResumeText({ opRef: f.job().opRef, purpose }));
      f.model(owned);
      return { status: 'ok' };
    },
  });
  await f.compact(owned);
  f.model(owned);
  await until(() => f.job().sourceWakeObserved);
  await sleep(100);
  assert.equal(handovers, 1);
  assert.deepEqual(wakes, ['source_model_unavailable']);
  assert.equal(f.job().phase, 'source_wake');
  assert.equal(f.job().finishedAtMs, undefined);
  assert.equal(f.job().sourceWakeAttempt.count, 1);
});

test('integrated handover creates one successor after stagnant same-reference user steps', async t => {
  const f = await fixture(t);
  if (!fs.existsSync(path.join(f.installed.targetRoot, 'src', 'app-handover.mjs'))) {
    t.skip('B handover module is not present in the standalone A branch');
    return;
  }
  f.seed(owned);
  const target = 'new-native';
  const projectId = 'test-project';
  const source = { id: owned, annotations: { title: '测试源窗口' }, state: { runState: idle },
    metadata: { projectId, modelSelector: 'flash_lite' } };
  const successor = { id: target, state: { runState: running }, metadata: { projectId, modelSelector: 'flash_lite' } };
  const creates = [];
  const updates = [];
  const server = http.createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const body = JSON.parse(Buffer.concat(parts));
    const method = req.url.split('/').at(-1);
    if (method === 'GetConversation') {
      res.end(JSON.stringify({ conversation: body.conversationId === owned ? source : successor }));
    } else if (method === 'CreateConversation') {
      creates.push(body);
      successor.metadata.tags = body.tags;
      f.user(target, body.prompt[0].text);
      f.model(target);
      res.end(JSON.stringify({ conversation: successor }));
    } else if (method === 'UpdateConversation') {
      updates.push(body);
      source.annotations = body.annotations;
      res.end(JSON.stringify({ conversation: source }));
    } else {
      res.statusCode = 404;
      res.end('{}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  f.closers.push(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  Object.assign(f.env, { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${server.address().port}`, ANTIGRAVITY_CSRF_TOKEN: 'fixture-only' });
  f.start({
    timing: { ...timing, resumeBackoffsMs: [45, 65, 85] },
    sendCompact: async () => { f.user(owned, '/compact'); f.checkpoint(owned); return { status: 'ok' }; },
    sendResume: async ({ purpose }) => {
      f.user(owned, core.appCompactResumeText({ opRef: f.job().opRef, purpose }));
      return { status: 'ok' };
    },
  });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.model(owned);
  const finished = await until(() => {
    const job = f.job();
    return job.finishedAtMs !== undefined && job;
  });
  assert.equal(finished.phase, 'completed', finished.reason);
  assert.equal(f.job().resumeAttempt.count, 4);
  assert.equal(f.job().newConversationId, target);
  assert.equal(creates.length, 1);
  assert.equal(creates[0].projectId, projectId);
  assert.equal(creates[0].model, 'flash_lite');
  assert.equal(creates[0].prompt[0].text.split(keep).length - 1, 1);
  assert.deepEqual(updates, [{ conversationId: owned, annotations: { title: '测试源窗口（已交接）' } }]);
});

test('actual installed worker reclaims a dead PID using its durable attempt and exact native wire shapes', async t => {
  const f = await fixture(t);
  f.seed(owned);
  let state = idle;
  const posts = [];
  let compactSocket;
  const server = http.createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const body = JSON.parse(Buffer.concat(parts));
    if (req.url.endsWith('/GetConversation')) {
      assert.deepEqual(body, { conversationId: owned });
      res.end(JSON.stringify({ conversation: { id: owned, state: { runState: state } } }));
    } else {
      posts.push(body);
      if (posts.length === 1) {
        compactSocket = res;
        f.user(owned, '/compact');
        f.checkpoint(owned);
        state = running;
      } else {
        f.user(owned, body.items[0].text);
        f.model(owned);
        res.end('{}');
      }
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  f.closers.push(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const cwd = path.dirname(f.installed.manifestPath);
  const data = path.join(f.homeDir, '.gemini', 'antigravity', 'sidecar_data', 'compact-switch', 'app-auto-compact', 'data');
  const childEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:FUTUREAIDE_|COMPACT_SWITCH_|ANTIGRAVITY_)/i.test(key))),
    ...f.env, ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${server.address().port}`,
    ANTIGRAVITY_CSRF_TOKEN: 'fixture-only', ANTIGRAVITY_EXECUTABLE_DATA_DIR: data,
  };
  const start = () => {
    const child = spawn(fs.realpathSync(process.execPath), read(f.installed.manifestPath).args, {
      cwd, env: childEnv, stdio: 'ignore', windowsHide: true,
    });
    const exited = once(child, 'exit');
    f.closers.push(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await exited; });
    return { child, exited };
  };
  const first = start();
  await until(() => fs.existsSync(f.hostFile) && read(f.hostFile).pid === first.child.pid);
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.model(owned);
  await until(() => compactSocket);
  assert.equal(f.job().compactAttempt.outcome, 'unknown');
  const ticket = f.job().ticket;
  first.child.kill();
  await first.exited;
  const second = start();
  state = idle;
  await until(() => f.job().phase === 'completed');
  assert.equal(f.job().ticket, ticket);
  assert.equal(f.job().owner.pid, second.child.pid);
  assert.deepEqual(posts, [
    { cascadeId: owned, items: [{ item: { slashCommand: { info: { name: 'compact', type: 1 }, argumentValues: {} } } }] },
    { cascadeId: owned, items: [{ text: core.appCompactResumeText({ opRef: f.job().opRef }) }] },
  ]);
});
