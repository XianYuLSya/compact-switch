import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import test from 'node:test';
import * as core from '../src/core.mjs';
import { installAntigravityAppPlugin } from '../install.mjs';

const queued = '已排队压缩，请结束本轮';
const unavailable = '暂不可用，继续工作稍后再试';
const idle = 'RUN_STATE_IDLE';
const running = 'RUN_STATE_RUNNING';
const owned = 'native-a';
const keep = '  第一行 😀\r\n\t第二行  ';
const continuePrompt = '  继续\n  检查 😀  ';
const goal = '  总目标  ';
const timing = {
  pollMs: 8, resumeCheckMs: 8, quietMs: 55, observationGapMs: 100, retryMs: [110, 180],
  backgroundWakeGraceMs: 50,
  phaseDeadlineMs: 4000, anomalyBudgetMs: 1100, receiptDeadlineMs: 2500, pickupDeadlineMs: 1000,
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

async function fixture(t, appTiming = {}) {
  core.createAppCompactOwner();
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
    env, argv: [], cwd: homeDir, appTiming: { warmMs: 100, coldMs: 1800, readMs: 8, ...appTiming },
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
  const user = (id, content, status = 'DONE') => add(id, { source: 'USER_EXPLICIT', type: 'USER_INPUT', status, content });
  const model = (id, pending = false) => add(id, {
    source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'flash_lite',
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
  const status = id => runtime.handleToolCall('compact_switch_status', { diagnose: true }, request(id), ui).then(r => r.content[0].text);
  return { homeDir, env, installed, runtime, start, startAppAutoCompactWorker, hostFile, config, disable,
    add, user, model, checkpoint, seed, job, compact, status, closers };
}

const fixtureConversation = (id, tags = []) => ({
  id, annotations: { title: `合成会话 ${id}`, archived: false },
  metadata: { projectId: 'review-project', model: 'flash_lite', tags },
  state: { runState: idle },
});

async function fixtureHost(f) {
  const source = fixtureConversation(owned);
  const conversations = new Map([[owned, source]]);
  const calls = [];
  const handlers = {};
  const reply = (response, status, body) =>
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  const server = http.createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      const method = request.url.split('/').at(-1);
      calls.push({ method, body });
      if (handlers[method]) return await handlers[method](body, response);
      if (method === 'GetConversation') {
        const conversation = conversations.get(body.conversationId);
        return reply(response, conversation ? 200 : 404, { conversation });
      }
      if (method === 'ListConversations') return reply(response, 200, { conversations: [...conversations.values()] });
      if (method === 'UpdateConversation') {
        Object.assign(conversations.get(body.conversationId).annotations, body.annotations);
        return reply(response, 200, {});
      }
      return reply(response, 404, {});
    } catch (error) {
      if (!response.headersSent) return reply(response, 500, { error: String(error) });
      response.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  f.closers.push(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  Object.assign(f.env, {
    ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${server.address().port}`,
    ANTIGRAVITY_CSRF_TOKEN: 'fixture-only',
  });
  return { source, conversations, calls, handlers, reply };
}

async function launchFixtureWorker(f, clockOffset = 0) {
  const manifest = read(f.installed.manifestPath);
  const dataDir = path.join(f.homeDir, '.gemini', 'antigravity', 'sidecar_data', 'compact-switch', 'app-auto-compact', 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:FUTUREAIDE_|COMPACT_SWITCH_|ANTIGRAVITY_)/i.test(key))),
    ...f.env, ...manifest.env, ANTIGRAVITY_EXECUTABLE_DATA_DIR: dataDir,
  };
  const clock = `const read = Date.now; Date.now = () => read() + ${clockOffset};`;
  const clockArgs = clockOffset ? ['--import', `data:text/javascript,${encodeURIComponent(clock)}`] : [];
  const child = spawn(manifest.command, [...clockArgs, ...manifest.args], {
    cwd: path.dirname(f.installed.manifestPath), env, stdio: 'ignore', windowsHide: true,
  });
  const exited = once(child, 'exit');
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  };
  f.closers.push(stop);
  await until(() => fs.existsSync(f.hostFile) && read(f.hostFile).pid === child.pid, 8000);
  return { child, stop };
}

test('App-only installation and static card preserve the exact gate and legacy card', async t => {
  const f = await fixture(t);
  const manifest = read(f.installed.manifestPath);
  assert.ok(path.isAbsolute(manifest.command));
  assert.equal(manifest.command, fs.realpathSync(process.execPath));
  assert.deepEqual(manifest.args, [path.join(f.installed.targetRoot, 'bin', 'app-auto-compact.mjs')]);
  assert.equal(manifest.restart_policy, 'on-failure');
  assert.match(read(path.join(f.installed.targetRoot, 'hooks.json'))['compact-switch-guard'].Stop[0].command, /--event Stop$/);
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

test('installed MCP refreshes changed tools and card on the next request after idle', async t => {
  const f = await fixture(t);
  const mcp = spawn(process.execPath, [f.installed.mcpServerPath], {
    cwd: f.homeDir, env: { ...process.env, ...f.env, COMPACT_SWITCH_CARD_HTML: '' },
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
  });
  const exited = once(mcp, 'exit');
  f.closers.push(async () => { mcp.stdin.end(); await exited; });
  const lines = createInterface({ input: mcp.stdout });
  const messages = [];
  lines.on('line', line => messages.push(JSON.parse(line)));
  const send = (method, id, params) => mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, id, params })}\n`);
  const reply = id => until(() => messages.find(message => message.id === id));

  send('initialize', 1);
  await reply(1);
  send('notifications/initialized');
  const uri = 'ui://compact-switch/compact-card.html';
  send('resources/subscribe', 2, { uri });
  await reply(2);
  const runtimeFile = path.join(f.installed.targetRoot, 'src', 'mcp-runtime.mjs');
  const cardFile = path.join(f.installed.targetRoot, 'ui', 'compact-card.html');
  const runtime = fs.readFileSync(runtimeFile, 'utf8');
  fs.writeFileSync(runtimeFile, runtime.replace("name: 'compact_switch_status'", "name: 'fixture_refreshed_status'"));
  fs.appendFileSync(cardFile, '\n<!-- fixture refresh -->\n');
  await sleep(700);
  assert.deepEqual(messages.map(message => message.id), [1, 2]);

  send('tools/list', 3);
  assert.equal((await reply(3)).result.tools[0].name, 'fixture_refreshed_status');
  assert.deepEqual(messages.slice(2, -1).map(message => message.method), [
    'notifications/resources/updated', 'notifications/resources/list_changed', 'notifications/tools/list_changed',
  ]);
  assert.equal(messages[2].params.uri, uri);
  send('resources/read', 4, { uri });
  assert.match((await reply(4)).result.contents[0].text, /<!-- fixture refresh -->/);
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
  const worker = f.start({
    timing: { ...timing, anomalyBudgetMs: 8000, phaseDeadlineMs: 12000 },
    getConversation: async ({ conversationId }) => {
      if (conversationId === denied) throw rpc(403);
      return { id: conversationId, state: { runState: running } };
    },
  });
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
  assert.notEqual(f.job(denied).ticket, deniedTicket);
  assert.equal(f.job().ticket, coldTicket);
  assert.equal(fs.readFileSync(f.config, 'utf8'), configBefore);
  await until(() => f.job().phase === 'waiting');
  assert.match(await f.status(owned), /observed.*等待本轮结束/);
  const hostBefore = fs.readFileSync(f.hostFile, 'utf8');
  installAntigravityAppPlugin({ homeDir: f.homeDir, nodeExec: process.execPath });
  assert.equal(fs.readFileSync(f.hostFile, 'utf8'), hostBefore);
  f.disable();
  const configDisabled = fs.readFileSync(f.config, 'utf8');
  assert.equal((await f.compact(owned)).content[0].text, queued);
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
  assert.equal(f.job().phase, 'cancelled');
  assert.match(await f.status(owned), /observed.*已停止.*执行器未回执/);
  f.model(owned);
  let reads = 0;
  let writes = 0;
  const worker = f.start({
    getConversation: async () => { reads++; return { id: owned, state: { runState: idle } }; },
    sendCompact: async () => { writes++; return { status: 'ok' }; },
  });
  await sleep(90);
  assert.deepEqual([reads, writes], [0, 0]);
  assert.equal(f.job().ticket, ticket);
  assert.equal((await f.compact(owned)).content[0].text, queued);
  assert.notEqual(f.job().ticket, ticket);
  assert.equal(f.job().acceptedInstanceId, worker.owner.instanceId);
});

test('a reused live PID cannot block the takeover of a durably accepted ticket', async t => {
  const f = await fixture(t);
  f.seed(owned);
  const unrelated = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
    cwd: f.homeDir, env: { ...process.env, ...f.env }, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true,
  });
  const exited = once(unrelated, 'exit');
  f.closers.push(async () => { unrelated.stdin.end(); await exited; });
  const attempt = f.compact(owned);
  const job = f.job();
  const owner = { ...core.createAppCompactOwner(), pid: unrelated.pid };
  assert.equal(core.appCompactOwnerIsCurrent(owner), false);
  const file = path.join(core.appCompactDirectory(f.env), `${owned}.${job.ticket}.json`);
  core.writeJsonAtomically(file, {
    ...job, owner, claimedAtMs: job.createdAtMs, acceptedAtMs: job.createdAtMs, acceptedInstanceId: owner.instanceId,
  });
  assert.equal((await attempt).content[0].text, queued);
  const worker = f.start({
    timing: { ...timing, pickupDeadlineMs: 6500 },
    getConversation: async () => ({ id: owned, state: { runState: running } }),
  });
  await until(() => f.job().acceptedInstanceId === worker.owner.instanceId, 8000);
  assert.equal((await f.compact(owned)).content[0].text, queued);
  assert.equal(f.job().ticket, job.ticket);
  assert.deepEqual(f.job().owner, worker.owner);
  assert.equal(unrelated.exitCode, null);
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
  const sendResume = async ({ conversationId }) => {
    resumeCalls.push(conversationId);
    f.user(conversationId, '继续');
    return { status: 'ok' };
  };
  f.seed(owned);
  f.seed(other);
  const first = f.start({ getConversation: run(owned), sendCompact, sendResume });
  const second = f.start({ getConversation: run(other), sendCompact, sendResume });
  f.env.ANTIGRAVITY_CONVERSATION_ID = other;
  const results = await Promise.all([
    f.runtime.handleToolCall('compact_switch_compact', { keep, continuePrompt, goal, conversationId: other }, request(owned), ui),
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
  const payload = { conversation_id: owned, lastUserInput: '继续' };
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

test('first App resume yields to native turns after the checkpoint', async t => {
  for (const [type, source, outcome] of [
    ['SYSTEM_MESSAGE', 'SYSTEM', 'resumed_externally'],
    ['EPHEMERAL_MESSAGE', 'SYSTEM', 'resumed_externally'],
    ['USER_INPUT', 'SYSTEM_SDK', 'resumed_externally'],
    ['USER_INPUT', 'USER_EXPLICIT', 'user_intervened'],
    ['SYSTEM_MESSAGE', 'SYSTEM', 'resumed_in_place'],
  ]) {
    await t.test(`${type}/${source}: ${outcome}`, async t => {
      const f = await fixture(t);
      let runState = idle;
      let sends = 0;
      let checkpoint;
      f.seed(owned);
      f.start({
        getConversation: async () => ({ id: owned, state: { runState } }),
        sendCompact: async () => {
          f.user(owned, '/compact');
          checkpoint = f.checkpoint(owned);
          f.add(owned, { type, source, status: 'DONE', content: 'Native wake' });
          if (outcome !== 'user_intervened') runState = running;
          return { status: 'ok' };
        },
        sendResume: async () => {
          sends++;
          f.user(owned, '继续');
          f.model(owned);
          return { status: 'ok' };
        },
      });
      assert.equal((await f.compact(owned)).content[0].text, queued);
      f.model(owned);
      if (outcome !== 'user_intervened') {
        await until(() => f.job().reason === 'waiting_for_idle');
        f.model(owned);
        if (outcome === 'resumed_in_place') f.add(owned, { type: 'TURN_FAILED', source: 'SYSTEM', status: 'DONE' });
        assert.equal(f.job().resumeAttempt, undefined);
        assert.equal(f.job().finishedAtMs, undefined);
        runState = idle;
      }
      await until(() => f.job().finishedAtMs !== undefined);
      assert.equal(f.job().phase, outcome === 'user_intervened' ? 'cancelled' : 'completed');
      assert.equal(f.job().reason, outcome);
      assert.equal(sends, outcome === 'resumed_in_place' ? 1 : 0);
      if (outcome === 'resumed_externally') {
        assert.equal(f.job().checkpointStepIndex, checkpoint);
        assert.equal(f.job().resumeAttempt, undefined);
        assert.match(await f.status(owned), /已由外部消息唤醒/);
      }
    });
  }
});

test('external wake requires a fresh inbound turn with a successful planner response', async t => {
  const planner = turn_id => ({ type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', turn_id });
  const wake = turn_id => ({ type: 'EPHEMERAL_MESSAGE', source: 'SYSTEM', status: 'DONE', turn_id });
  for (const [name, tail, externally] of [
    ['late compact turn', [planner('compact')], false],
    ['late untagged planner without an inbound trigger', [planner()], false],
    ['older turn after a fresh trigger', [wake('wake'), planner('original')], false],
    ['late compact planner after a fresh trigger', [wake(), planner('compact')], false],
    ['fresh response amid old late planners', [wake(), planner('compact'), planner('wake')], true],
    ['new inbound trigger without a planner', [wake('wake')], false],
    ['unidentified failure belongs to the planner turn', [wake(), planner('wake'),
      { type: 'TURN_FAILED', source: 'SYSTEM', status: 'DONE' }], false],
    ['unidentified error belongs to the active wake', [wake('wake'), planner('wake'),
      { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'ERROR' }], false],
    ['old identified failure leaves a fresh planner valid', [wake('wake'), planner('wake'),
      { type: 'TURN_FAILED', source: 'SYSTEM', status: 'DONE', turn_id: 'original' }], true],
    ['failed wake followed by a successful different wake', [wake(), planner('a'),
      { type: 'TURN_FAILED', source: 'SYSTEM', status: 'DONE' }, wake(), planner('b')], true],
  ]) {
    await t.test(name, async t => {
      const f = await fixture(t);
      let sends = 0;
      f.add(owned, { source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
        turn_id: 'original', content: 'initial task' });
      f.model(owned, true);
      f.start({
        getConversation: async () => fixtureConversation(owned),
        sendCompact: async () => {
          f.add(owned, { source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', turn_id: 'compact', content: '/compact' });
          f.checkpoint(owned);
          for (const row of tail) f.add(owned, row);
          return { status: 'ok' };
        },
        sendResume: async () => { sends++; f.user(owned, '继续'); f.model(owned); return { status: 'ok' }; },
      });
      assert.equal((await f.compact(owned)).content[0].text, queued);
      f.model(owned);
      await until(() => f.job().finishedAtMs !== undefined);
      assert.equal(f.job().reason, externally ? 'resumed_externally' : 'resumed_in_place');
      assert.equal(sends, externally ? 0 : 1);
    });
  }
});

const waitTask = `${owned}/task-785`;
const taskLog = f => path.join(f.homeDir, '.gemini', 'antigravity', 'brain', owned, '.system_generated', 'tasks', 'task-785.log');
const restartText = 'All your background tasks have been stopped due to server restart';
const restartNotice = { source: 'SYSTEM', type: 'EPHEMERAL_MESSAGE', status: 'DONE', content: restartText };

function finishBackgroundWait(f) {
  f.add(owned, { source: 'SYSTEM', type: 'EPHEMERAL_MESSAGE', status: 'DONE',
    content: `Task id "${waitTask}" finished` });
  f.model(owned);
}

function writeTaskLog(f) {
  const log = taskLog(f);
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, 'running');
}

function startBackgroundWait(f, { name = 'run_command', daemon = false, interleave } = {}) {
  f.add(owned, { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
    { id: 'other', name: 'unrelated' },
    { id: 'wait', name, arguments: JSON.stringify({ CommandLine: 'futureaide-wait', IsDaemon: daemon }) },
  ] });
  interleave?.();
  f.add(owned, { source: 'SYSTEM', type: 'TOOL_RESULT', status: 'DONE', tool_call_id: 'wait',
    content: `Tool is running as a background task with task id: ${waitTask}` });
  f.add(owned, { source: 'SYSTEM', type: 'TOOL_RESULT', status: 'DONE', tool_call_id: 'other' });
}

function nativeTaskCall(f, name, args) {
  f.add(owned, { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
    tool_calls: [{ function: { name, arguments: JSON.stringify(JSON.stringify(args)) } }] });
}

function nativeTaskResult(f, content, status = 'DONE') {
  f.add(owned, { source: 'MODEL', type: 'GENERIC', status, content });
}

function nativeTaskStart(f, taskId, name = 'run_command', args = { CommandLine: 'futureaide-wait' }) {
  nativeTaskCall(f, name, args);
  nativeTaskResult(f, `Tool is running as a background task with task id: ${taskId}`);
}

function nativeSummary(f, body) {
  f.add(owned, { source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE',
    content: `<CONTEXT_SUMMARY>\n${body}\n</CONTEXT_SUMMARY>` });
}

const hasNativeBackground = f => core.appCompactHasBackgroundTask(
  core.readAppCompactTranscript({ conversationId: owned, env: f.env }),
);

async function nativeWakeHost(f, checkpoint, workerTiming = timing) {
  const h = await fixtureHost(f);
  const sends = [];
  h.handlers.SendUserCascadeMessage = ({ cascadeId, items }, response) => {
    assert.equal(cascadeId, owned);
    if (items[0].text) {
      sends.push(items);
      f.user(owned, items[0].text);
      f.model(owned);
    } else {
      f.user(owned, '/compact');
      checkpoint();
    }
    h.reply(response, 200, {});
  };
  const worker = f.start({ timing: workerTiming });
  return { sends, worker };
}

test('desktop restart traces a1dee7ee and b125dc14 resume once with plain text', async t => {
  const f = await fixture(t);
  const daemon = `${owned}/task-daemon`;
  const timer = `${owned}/task-timer`;
  const absent = `${owned}/task-absent`;
  const killed = `${owned}/task-killed`;
  writeTaskLog(f);
  nativeTaskStart(f, waitTask);
  nativeTaskCall(f, 'run_command', { CommandLine: 'old unpaired call' });
  f.add(owned, { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING' });
  assert.equal(hasNativeBackground(f), true);
  f.user(owned, restartText);
  assert.equal(hasNativeBackground(f), true);
  f.add(owned, restartNotice);
  nativeTaskResult(f, `Tool is running as a background task with task id: ${owned}/task-late`);
  assert.equal(hasNativeBackground(f), false);

  nativeTaskStart(f, daemon, 'run_command', { IsDaemon: true });
  assert.equal(hasNativeBackground(f), false);
  nativeTaskStart(f, timer, 'schedule', { Prompt: 'Check the other task' });
  assert.equal(hasNativeBackground(f), true);
  f.add(owned, { source: 'SYSTEM', type: 'EPHEMERAL_MESSAGE', status: 'DONE',
    content: `<EPHEMERAL_MESSAGE sender=${timer}>\nCheck whether Task id "${waitTask}" is still running.\n</EPHEMERAL_MESSAGE>` });
  assert.equal(hasNativeBackground(f), false);
  nativeTaskStart(f, absent);
  nativeTaskCall(f, 'manage_task', { Action: 'kill', TaskId: absent });
  nativeTaskResult(f, `cannot kill task "${absent}": task is not running (status: DONE)`, 'ERROR');
  assert.equal(hasNativeBackground(f), false);
  nativeTaskStart(f, killed);
  nativeTaskCall(f, 'manage_task', { Action: 'kill', TaskId: killed });
  nativeTaskResult(f, `Task "${killed}" killed`);
  assert.equal(hasNativeBackground(f), false);

  f.seed(owned);
  const { sends } = await nativeWakeHost(f, () => nativeSummary(f, '# Running Background Tasks\n' +
    [JSON.stringify({ taskId: daemon, details: { status: 'RUNNING' } }),
      JSON.stringify({ taskId: absent, status: 'DONE' })].join('\n')));
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.model(owned);
  await until(() => f.job().finishedAtMs !== undefined);
  assert.equal(f.job().reason, 'resumed_in_place');
  assert.equal(f.job().backgroundWake, undefined);
  assert.deepEqual(sends, [[{ text: '继续' }]]);
});

test('the latest structured checkpoint accounts for each live bare task object', async t => {
  const f = await fixture(t);
  const second = `${owned}/task-second`;
  nativeSummary(f, '# Running Background Tasks\n' +
    [JSON.stringify({ taskId: waitTask, details: { status: 'RUNNING', message: 'escaped "}" and { braces' } }, null, 2),
      JSON.stringify({ taskId: second, status: 'RUNNING' }, null, 2)].join('\n'));
  assert.equal(hasNativeBackground(f), true);
  f.add(owned, { ...restartNotice, content: `Task id "${waitTask}" finished` });
  assert.equal(hasNativeBackground(f), true);
  f.add(owned, { ...restartNotice, content: `Task id "${second}" finished` });
  assert.equal(hasNativeBackground(f), false);
  nativeSummary(f, '# Running Background Tasks\n' + JSON.stringify({ taskId: `${owned}/task-omitted` }));
  assert.equal(hasNativeBackground(f), true);
  const terminals = ['DONE', 'ERROR', 'FAILED', 'KILLED', 'CANCELED', 'CANCELLED'].map((status, index) => {
    const taskId = `${owned}/task-terminal-${index}`;
    return JSON.stringify(index % 2 ? { taskId, status } : { taskId, details: { status } });
  });
  nativeSummary(f, '# Running Background Tasks\n' + terminals.join('\n'));
  assert.equal(hasNativeBackground(f), false);
  nativeSummary(f, '# Running Background Tasks\n' + JSON.stringify({ taskId: `${owned}/task-live` }));
  nativeSummary(f, '# User Requests\nContinue the work');
  assert.equal(hasNativeBackground(f), false);
});

test('Android a18a3722 trace waits through the restart generation and completes on a native planner turn', async t => {
  const f = await fixture(t);
  writeTaskLog(f);
  nativeTaskStart(f, `${owned}/task-stale`);
  f.add(owned, restartNotice);
  nativeTaskStart(f, waitTask);
  f.seed(owned);
  const { sends } = await nativeWakeHost(f, () => nativeSummary(f, '# Running Background Tasks\n' +
    JSON.stringify({ taskId: waitTask, details: { status: 'RUNNING' } }, null, 2)));
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.model(owned);
  await until(() => f.job().reason === 'waiting_background_wakeup');
  f.add(owned, { source: 'SYSTEM_SDK', type: 'USER_INPUT', status: 'DONE', content: 'Post-checkpoint hook' });
  const beforeHook = f.job().lastCheckedAtMs;
  await until(() => f.job().lastCheckedAtMs > beforeHook);
  assert.equal(f.job().finishedAtMs, undefined);
  assert.deepEqual(sends, []);
  finishBackgroundWait(f);
  await until(() => f.job().finishedAtMs !== undefined);
  assert.equal(f.job().phase, 'completed');
  assert.equal(f.job().outcome, 'awaiting_background_wakeup');
  assert.match(await f.status(owned), /压缩后已由后台任务唤醒/);
  assert.deepEqual(sends, []);
});

test('background wake grace handles lost wakeups, active planners, and real user intervention', async t => {
  for (const mode of ['host restart', 'silent exit', 'failed native turn', 'active native turn', 'user intervention']) {
    await t.test(mode, async t => {
      const f = await fixture(t);
      let offset = 0;
      const workerTiming = { ...timing, backgroundWakeGraceMs: 200, nowMs: () => Date.now() + offset };
      f.seed(owned);
      nativeTaskStart(f, waitTask);
      const { sends } = await nativeWakeHost(f, () => f.checkpoint(owned), workerTiming);
      assert.equal((await f.compact(owned)).content[0].text, queued);
      f.model(owned);
      await until(() => f.job().reason === 'waiting_background_wakeup');
      const anomaly = f.job().sourceProgress.abnormalMs;
      const checkedAt = f.job().lastCheckedAtMs;
      offset = timing.phaseDeadlineMs + 100;
      await until(() => f.job().lastCheckedAtMs > checkedAt + timing.phaseDeadlineMs);
      assert.equal(f.job().sourceProgress.abnormalMs, anomaly);
      assert.equal(f.job().finishedAtMs, undefined);
      f.user(owned, 'Rejected input', 'REJECTED');
      f.user(owned, 'Canceled input', 'CANCELED');
      if (mode === 'user intervention') {
        f.user(owned, 'Accepted input');
      } else if (mode === 'host restart') {
        f.add(owned, { ...restartNotice, source: 'SYSTEM_SDK', type: 'USER_INPUT' });
      } else {
        nativeSummary(f, '# Conversation Logs\nNo tasks remain');
        f.add(owned, { source: 'SYSTEM_SDK', type: 'USER_INPUT', status: 'DONE', content: 'Hook without a planner' });
      }
      if (mode !== 'user intervention') {
        await until(() => f.job().backgroundWake?.inactiveSinceMs != null);
        assert.equal(f.job().finishedAtMs, undefined);
        assert.deepEqual(sends, []);
        if (mode === 'active native turn') {
          f.add(owned, { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING' });
        } else if (mode === 'failed native turn') {
          f.model(owned);
          f.add(owned, { source: 'SYSTEM', type: 'TURN_FAILED', status: 'DONE' });
        }
      }
      await until(() => f.job().finishedAtMs !== undefined);
      const reason = mode === 'user intervention' ? 'user_intervened' :
        mode === 'active native turn' ? 'awaiting_background_wakeup' : 'resumed_in_place';
      assert.equal(f.job().reason, reason);
      assert.equal(f.job().phase, mode === 'user intervention' ? 'cancelled' : 'completed');
      assert.deepEqual(sends, reason === 'resumed_in_place' ? [[{ text: '继续' }]] : []);
    });
  }
});

test('periodic pointer scan picks up tickets without fs.watch events', async t => {
  const f = await fixture(t);
  f.seed(owned);
  const { sends, worker } = await nativeWakeHost(f, () => f.checkpoint(owned), { ...timing, scanMs: 20 });
  worker.watcher.removeAllListeners('change');
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.user(owned, 'Rejected before the checkpoint', 'REJECTED');
  f.model(owned);
  await until(() => f.job().finishedAtMs !== undefined);
  assert.equal(f.job().reason, 'resumed_in_place');
  assert.deepEqual(sends, [[{ text: '继续' }]]);
});

test('background waits survive compacted history, system steps, and quoted sender text', async t => {
  for (const [name, setup] of [
    ['context summary without a start receipt', f => f.add(owned, { type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE',
      content: '<CONTEXT_SUMMARY>\n# Running Background Tasks\n```json\n' +
        JSON.stringify([{ taskId: waitTask, details: { status: 'RUNNING' } }], null, 2) + '\n```\n</CONTEXT_SUMMARY>' })],
    ['system and planner rows between the call and tool receipt', f => startBackgroundWait(f, { interleave: () => {
      f.add(owned, { type: 'EPHEMERAL_MESSAGE', source: 'SYSTEM', status: 'DONE', content: 'queued update' });
      f.add(owned, { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', tool_calls: [{ id: 'later', name: 'other' }] });
    } })],
    ['MODEL and USER quote a sender and terminal status', f => {
      startBackgroundWait(f);
      const quote = `sender=${waitTask}\nTask id "${waitTask}" finished`;
      f.add(owned, { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: quote, tool_calls: [] });
      f.user(owned, quote);
    }],
    ['a timeout notification says the task is still running', f => {
      startBackgroundWait(f);
      f.add(owned, { type: 'EPHEMERAL_MESSAGE', source: 'SYSTEM', status: 'DONE',
        content: `sender=${waitTask}\nTask id "${waitTask}" is still running (NotificationTimeoutSeconds).` });
    }],
    ['a timeout template directly follows the sender envelope', f => {
      startBackgroundWait(f);
      f.add(owned, { type: 'EPHEMERAL_MESSAGE', source: 'SYSTEM', status: 'DONE',
        content: `<EPHEMERAL_MESSAGE sender=${waitTask} recipient=model>\nThe task is still running after the notification timeout.\n</EPHEMERAL_MESSAGE>` });
    }],
    ['deleting a log leaves a recorded task pending', f => {
      startBackgroundWait(f);
      writeTaskLog(f);
      fs.unlinkSync(taskLog(f));
    }],
    ['failed manage_task kill does not end a task', f => {
      startBackgroundWait(f);
      f.add(owned, { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE',
        tool_calls: [{ id: 'kill', name: 'manage_task', arguments: { Action: 'kill', TaskId: waitTask } }] });
      f.add(owned, { type: 'TOOL_RESULT', source: 'TOOL', tool_call_id: 'kill', status: 'FAILED',
        content: `Task "${waitTask}" killed` });
    }],
  ]) {
    await t.test(name, async t => {
      const f = await fixture(t);
      setup(f);
      f.seed(owned);
      let sends = 0;
      f.start({
        getConversation: async () => fixtureConversation(owned),
        sendCompact: async () => { f.user(owned, '/compact'); f.checkpoint(owned); return { status: 'ok' }; },
        sendResume: async () => { sends++; f.user(owned, '继续'); f.model(owned); return { status: 'ok' }; },
      });
      assert.equal((await f.compact(owned)).content[0].text, queued);
      f.model(owned);
      await until(() => f.job().reason === 'waiting_background_wakeup');
      assert.equal(f.job().finishedAtMs, undefined);
      finishBackgroundWait(f);
      await until(() => f.job().finishedAtMs !== undefined);
      assert.equal(f.job().reason, 'awaiting_background_wakeup');
      assert.equal(sends, 0);
    });
  }
});

test('a pending futureaide-wait completes silently and its reply restores the resident content once', async t => {
  const f = await fixture(t);
  const board = path.join(f.homeDir, 'board.md');
  const role = 'builder';
  const roleText = '执行师角色原文';
  const boardText = '# 当前执行看板\n等待下属回包';
  Object.assign(f.env, { COMPACT_SWITCH_SKILL_DIR: f.homeDir, COMPACT_SWITCH_ROLE_PATTERN: '{role}.md' });
  fs.writeFileSync(path.join(f.homeDir, `${role}.md`), roleText);
  fs.writeFileSync(board, `${boardText}\n# 历史事项`);
  f.seed(owned);
  startBackgroundWait(f);
  let sends = 0;
  f.start({
    getConversation: async () => fixtureConversation(owned),
    sendCompact: async () => { f.user(owned, '/compact'); f.checkpoint(owned); return { status: 'ok' }; },
    sendResume: async () => { sends++; return { status: 'ok' }; },
  });
  assert.equal((await f.compact(owned, { role, board })).content[0].text, queued);
  f.model(owned);
  await until(() => f.job().reason === 'waiting_background_wakeup');
  assert.equal(f.job().finishedAtMs, undefined);
  assert.equal(f.job().resumeAttempt, undefined);
  assert.equal(sends, 0);
  assert.match(await f.status(owned), /已压缩，等待后台任务唤醒/);
  assert.equal(core.loadSessionState(owned, f.env).lastInjectedCompactStep, undefined);

  const reply = `sender=${waitTask}\n下属已回包`;
  f.add(owned, { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: reply });
  const { path: transcriptPath } = core.readAppCompactTranscript({ conversationId: owned, env: f.env });
  const payload = { hookEventName: 'PreInvocation', conversationId: owned, transcriptPath,
    systemMessage: { systemMessage: reply } };
  const hook = core.evaluateHookPayload(payload, f.env);
  const message = hook.injectSteps[0].systemMessage.systemMessage;
  assert.equal(hook.injectSteps.length, 1);
  for (const value of [goal, keep, roleText, boardText]) assert.equal(message.split(value).length - 1, 1);
  assert.equal(core.loadSessionState(owned, f.env).lastInjectedCompactStep, f.job().checkpointStepIndex);
  assert.deepEqual(core.evaluateHookPayload(payload, f.env), {});
  f.model(owned);
  await until(() => f.job().finishedAtMs !== undefined);
  assert.equal(f.job().phase, 'completed');
  assert.equal(f.job().reason, 'awaiting_background_wakeup');
  assert.equal(sends, 0);
});

test('daemon and ended background tasks leave the ordinary resume available', async t => {
  for (const [name, daemon, end] of [
    ['boolean daemon flag', true],
    ['string daemon flag', 'true'],
    ['schedule finished', false, `Task id "${waitTask}" finished`],
    ['sender reply', false, `sender=${waitTask}`],
    ['killed', false, `Task "${waitTask}" killed`],
    ['no longer running', false, `cannot kill task "${waitTask}": task is not running`],
    ['daemon with a residual log', true],
  ]) {
    await t.test(name, async t => {
      const f = await fixture(t);
      f.seed(owned);
      startBackgroundWait(f, { daemon, name: name === 'schedule finished' ? 'schedule' : 'run_command' });
      if (end) f.add(owned, { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: end });
      if (name === 'daemon with a residual log') writeTaskLog(f);
      let sends = 0;
      f.start({
        getConversation: async () => fixtureConversation(owned),
        sendCompact: async () => {
          f.user(owned, '/compact');
          f.checkpoint(owned);
          return { status: 'ok' };
        },
        sendResume: async () => { sends++; f.user(owned, '继续'); f.model(owned); return { status: 'ok' }; },
      });
      assert.equal((await f.compact(owned)).content[0].text, queued);
      f.model(owned);
      await until(() => f.job().finishedAtMs !== undefined);
      assert.equal(f.job().reason, 'resumed_in_place');
      assert.equal(sends, 1);
    });
  }
});

test('the current transcript tail settles all native background task terminal receipts', async t => {
  for (const [name, finishTask] of [
    ...['finished', 'failed', 'killed', 'terminated', 'cancelled', 'canceled', 'exited'].map(status => [status,
      f => f.add(owned, { type: 'EPHEMERAL_MESSAGE', source: 'SYSTEM', status: 'DONE',
        content: (status === 'killed' ? 'Task' : 'Task id') + ` "${waitTask}" ${status}` })]),
    ['manage_task kill', f => {
      f.add(owned, { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', turn_id: 'compact',
        tool_calls: [{ id: 'kill', name: 'manage_task', arguments: { Action: 'kill', TaskId: waitTask } }] });
      f.add(owned, { type: 'TOOL_RESULT', source: 'TOOL', status: 'DONE', tool_call_id: 'kill', content: 'Success' });
    }],
    ['typed manage_task receipt with truncated invocation', f => {
      f.add(owned, { type: 'TOOL_RESULT', source: 'TOOL', status: 'DONE', tool_name: 'manage_task',
        content: `Task "${waitTask}" killed` });
    }],
    ['cancelled task status belongs to the notification', f => {
      f.add(owned, { type: 'EPHEMERAL_MESSAGE', source: 'SYSTEM', status: 'CANCELLED',
        content: `Task id "${waitTask}" cancelled` });
    }],
  ]) {
    await t.test(name, async t => {
      const f = await fixture(t);
      f.seed(owned);
      startBackgroundWait(f);
      writeTaskLog(f);
      let sends = 0;
      f.start({
        getConversation: async () => fixtureConversation(owned),
        sendCompact: async () => {
          f.add(owned, { source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', turn_id: 'compact', content: '/compact' });
          f.checkpoint(owned);
          finishTask(f);
          return { status: 'ok' };
        },
        sendResume: async () => { sends++; f.user(owned, '继续'); f.model(owned); return { status: 'ok' }; },
      });
      assert.equal((await f.compact(owned)).content[0].text, queued);
      f.model(owned);
      await until(() => f.job().finishedAtMs !== undefined);
      assert.equal(f.job().reason, 'resumed_in_place');
      assert.equal(sends, 1);
    });
  }
});

test('subagent RPC distinguishes active, idle and archived children of the App conversation', async t => {
  for (const [name, runState, inSummary, deferred] of [
    ['running', running, false, true],
    ['cancelling', 'RUN_STATE_CANCELLING', true, true],
    ['idle', idle, true, false],
    ['archived', running, true, false],
    ['transient 503 with stale summary', idle, true, false],
    ['transient 503 with only metadata', idle, false, false],
    ['missing on host', undefined, true, false],
  ]) {
    await t.test(name, async t => {
      const f = await fixture(t);
      const child = 'native-child';
      const directory = path.join(f.homeDir, '.gemini', 'antigravity', 'brain', owned, '.system_generated', 'subagents');
      if (name !== 'cancelling') {
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(directory, 'child.json'), JSON.stringify({ state: 'SUBAGENT_STATE_ALIVE', conversationId: child }));
      }
      const childReads = [];
      const content = inSummary ? `<CONTEXT_SUMMARY>\n${JSON.stringify([{ running: true, conversationId: child }], null, 2)}\n</CONTEXT_SUMMARY>` : undefined;
      let sends = 0;
      f.seed(owned);
      f.start({
        getConversation: async ({ conversationId }) => {
          if (conversationId === owned) return fixtureConversation(owned);
          childReads.push(conversationId);
          if (!runState) throw rpc(404);
          if (name.startsWith('transient') && childReads.length === 1) throw rpc(503);
          return { id: child, state: { runState }, annotations: { archived: name === 'archived' } };
        },
        sendCompact: async () => {
          f.user(owned, '/compact');
          f.add(owned, { source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', content });
          return { status: 'ok' };
        },
        sendResume: async () => { sends++; f.user(owned, '继续'); f.model(owned); return { status: 'ok' }; },
      });
      assert.equal((await f.compact(owned)).content[0].text, queued);
      f.model(owned);
      if (deferred) {
        await until(() => f.job().reason === 'waiting_background_wakeup');
        assert.equal(f.job().finishedAtMs, undefined);
        f.add(owned, { source: 'SYSTEM_SDK', type: 'USER_INPUT', status: 'DONE', content: 'Child result' });
        f.model(owned);
      }
      await until(() => f.job().finishedAtMs !== undefined);
      assert.equal(f.job().phase, 'completed');
      assert.equal(f.job().reason, deferred ? 'awaiting_background_wakeup' : 'resumed_in_place');
      if (deferred) assert.ok(childReads.length >= 1);
      else assert.deepEqual(childReads, Array(name.startsWith('transient') ? 3 : 2).fill(child));
      assert.equal(sends, deferred ? 0 : 1);
    });
  }
});

test('the dispatch reread catches a newly active subagent or background task', async t => {
  for (const condition of [running, 'RUN_STATE_CANCELLING', 'task log', 'task transcript']) {
    await t.test(condition, async t => {
      const f = await fixture(t);
      const child = 'native-child';
      let childReads = 0;
      let sends = 0;
      f.seed(owned);
      f.start({
        getConversation: async ({ conversationId }) => {
          if (conversationId === owned) return fixtureConversation(owned);
          childReads++;
          if (childReads >= 2 && condition.startsWith('RUN_STATE_')) {
            return { id: child, state: { runState: condition } };
          }
          if (childReads === 2 && condition === 'task log') writeTaskLog(f);
          if (childReads === 2 && condition === 'task transcript') {
            nativeSummary(f, '# Running Background Tasks\n' + JSON.stringify({ taskId: waitTask }));
          }
          return fixtureConversation(child);
        },
        sendCompact: async () => {
          f.user(owned, '/compact');
          f.add(owned, { source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE',
            content: '<CONTEXT_SUMMARY>\n' + JSON.stringify({ conversationId: child, running: true }) + '\n</CONTEXT_SUMMARY>' });
          return { status: 'ok' };
        },
        sendResume: async () => { sends++; f.user(owned, '继续'); f.model(owned); return { status: 'ok' }; },
      });
      assert.equal((await f.compact(owned)).content[0].text, queued);
      f.model(owned);
      if (condition !== 'task log') {
        await until(() => f.job().reason === 'waiting_background_wakeup');
        assert.equal(f.job().finishedAtMs, undefined);
        finishBackgroundWait(f);
      }
      await until(() => f.job().finishedAtMs !== undefined);
      assert.equal(f.job().reason, condition === 'task log' ? 'resumed_in_place' : 'awaiting_background_wakeup');
      assert.ok(childReads >= 2);
      assert.equal(sends, condition === 'task log' ? 1 : 0);
    });
  }
});

test('the dispatch reread yields to an external wake that arrives before sending', async t => {
  const f = await fixture(t);
  let checkpoint;
  let rereads = 0;
  let sends = 0;
  f.seed(owned);
  f.start({
    getConversation: async () => {
      if (f.job()?.checkpointStepIndex === checkpoint && checkpoint !== undefined && ++rereads === 2) {
        f.add(owned, { type: 'EPHEMERAL_MESSAGE', source: 'SYSTEM', status: 'DONE', turn_id: 'cross-session' });
        f.add(owned, { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', turn_id: 'cross-session' });
      }
      return fixtureConversation(owned);
    },
    sendCompact: async () => { f.user(owned, '/compact'); checkpoint = f.checkpoint(owned); return { status: 'ok' }; },
    sendResume: async () => { sends++; f.user(owned, '继续'); f.model(owned); return { status: 'ok' }; },
  });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.model(owned);
  await until(() => f.job().finishedAtMs !== undefined);
  assert.equal(f.job().reason, 'resumed_externally');
  assert.equal(f.job().resumeAttempt, undefined);
  assert.equal(sends, 0);
});

test('two rejected compact attempts preserve a source conversation with pending background work', async t => {
  const f = await fixture(t);
  f.seed(owned);
  startBackgroundWait(f, { name: 'schedule' });
  let attempts = 0;
  let handovers = 0;
  let sends = 0;
  f.start({
    getConversation: async () => fixtureConversation(owned),
    sendCompact: async () => {
      attempts++;
      throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
    },
    resumeInNewConversation: async () => { handovers++; return { status: 'exhausted' }; },
    sendResume: async () => { sends++; return { status: 'ok' }; },
  });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.model(owned);
  await until(() => f.job().finishedAtMs !== undefined);
  assert.equal(f.job().phase, 'failed');
  assert.equal(f.job().reason, 'compact_failed_background_wait');
  assert.equal(f.job().checkpointStepIndex, undefined);
  const diagnosis = await f.status(owned);
  assert.match(diagnosis, /压缩未完成，已保留原会话等待后台任务/);
  assert.doesNotMatch(diagnosis, /已压缩，等待后台任务唤醒/);
  assert.deepEqual([attempts, handovers, sends], [2, 0, 0]);
});

test('default worker cadence survives pointer wakes during and after a native send', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  f.seed(owned);
  const reads = [];
  const compact = {};
  const resume = {};
  let runState = running;
  const notify = () => worker.watcher.emit('change', 'rename', `${owned}.current.json`);
  const worker = f.start({
    timing: {},
    getConversation: async () => {
      reads.push(performance.now());
      return { id: owned, state: { runState } };
    },
    sendCompact: async () => {
      compact.readIndex = reads.length;
      f.user(owned, '/compact');
      f.checkpoint(owned);
      notify();
      compact.sentAt = performance.now();
      return { status: 'ok' };
    },
    sendResume: async () => {
      resume.readIndex = reads.length;
      f.user(owned, '继续');
      f.model(owned);
      notify();
      resume.sentAt = performance.now();
      return { status: 'ok' };
    },
  });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  await until(() => f.job().reason === 'waiting_for_idle' && f.job().workStartedAtMs !== undefined);
  const waitingIndex = reads.length;
  f.model(owned);
  runState = idle;
  await until(() => f.job().compactAttempt?.outcome === 'submitted');
  assert.ok(reads[waitingIndex] - reads[waitingIndex - 1] >= 1900);
  notify();

  await until(() => f.job().resumeAttempt?.outcome === 'submitted');
  assert.ok(reads[compact.readIndex] - compact.sentAt >= 1900);
  notify();

  await until(() => f.job().phase === 'completed');
  assert.ok(reads[resume.readIndex] - resume.sentAt >= 1400);
  assert.equal(f.job().reason, 'resumed_in_place');
});

test('late resume receipt after a lost response never sends twice, and user intervention cancels a replacement ticket', async t => {
  const f = await fixture(t);
  f.seed(owned);
  let sends = 0;
  const worker = f.start({
    timing: { ...timing, retryMs: [500, 700] },
    getConversation: async () => ({ id: owned, state: { runState: idle } }),
    sendCompact: async () => { f.user(owned, '/compact'); f.checkpoint(owned); return { status: 'ok' }; },
    sendResume: async () => { sends++; throw Object.assign(new Error('lost reply'), { code: 'ECONNRESET' }); },
  });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  const old = f.job().ticket;
  f.model(owned);
  await until(() => f.job().resumeAttempt?.outcome === 'unknown' && f.job().reason === 'waiting_for_resume_input');
  await sleep(45);
  assert.equal(sends, 1);
  f.user(owned, '继续');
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

test('source retries stay on their selected conversation and wait for fresh IDLE', async t => {
  const f = await fixture(t);
  f.seed(owned);
  const sent = [];
  let runState = idle;
  let readFailed = false;
  let handovers = 0;
  f.start({
    getConversation: async () => {
      if (readFailed) throw rpc(404);
      return { id: owned, state: { runState } };
    },
    sendCompact: async () => { f.user(owned, '/compact'); f.checkpoint(owned); return { status: 'ok' }; },
    sendResume: async ({ conversationId, attemptNo, authorizeWrite }) => {
      assert.equal(conversationId, owned);
      assert.equal(runState, idle);
      assert.equal(authorizeWrite(), true);
      const text = '继续';
      sent.push({ text, attemptNo, sentAtMs: f.job().resumeAttempt.sentAtMs });
      if (attemptNo === 1) {
        readFailed = true;
        throw Object.assign(new Error('response lost after a possible write'), { code: 'ECONNRESET' });
      }
      f.user(owned, text);
      runState = running;
      return { status: 'ok' };
    },
    resumeInNewConversation: async () => { handovers++; return { status: 'waiting' }; },
  });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.model(owned);
  await until(() => f.job().reason === 'waiting_for_host');
  await sleep(175);
  assert.equal(sent.length, 1);
  assert.equal(f.job().executionConversationId, owned);
  readFailed = false;
  f.user(owned, sent[0].text, 'REJECTED');
  await until(() => runState === running);
  await sleep(timing.retryMs[1] + 50);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map(attempt => attempt.text), ['继续', '继续']);
  assert.deepEqual(sent.map(attempt => attempt.attemptNo), [1, 2]);
  assert.ok(sent[1].sentAtMs - sent[0].sentAtMs >= timing.retryMs[0]);
  f.model(owned);
  await until(() => f.job().phase === 'completed');
  assert.equal(handovers, 0);
});

test('a missing native step can conceal a user boundary and never authorizes another send', async t => {
  for (const recover of [false, true]) await t.test(recover ? 'the missing input arrives' : 'the gap never closes', async t => {
    const f = await fixture(t);
    f.seed(owned);
    let writes = 0;
    let handovers = 0;
    f.start({
      timing: { ...timing, anomalyBudgetMs: 510 },
      getConversation: async () => ({ id: owned, state: { runState: idle } }),
      sendCompact: async () => { f.user(owned, '/compact'); f.checkpoint(owned); return { status: 'ok' }; },
      sendResume: async () => {
        writes++;
        assert.equal(f.user(owned, '继续'), 5);
        f.add(owned, { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE' });
        return { status: 'ok' };
      },
      resumeInNewConversation: async () => { handovers++; return { status: 'waiting' }; },
    });
    assert.equal((await f.compact(owned)).content[0].text, queued);
    f.model(owned);
    await until(() => f.job().reason === 'waiting_for_transcript');
    await sleep(220);
    assert.equal(f.job().finishedAtMs, undefined);
    if (recover) f.add(owned, {
      step_index: 6, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '用户已接手',
    });
    await until(() => f.job().finishedAtMs !== undefined);
    assert.equal(f.job().phase, recover ? 'cancelled' : 'failed');
    assert.equal(f.job().reason, recover ? 'user_intervened' : 'waiting_for_transcript');
    assert.deepEqual([writes, handovers], [1, 0]);
  });
});

test('source retry exhaustion requires all three independent observation windows and stops polling', async t => {
  const f = await fixture(t);
  f.seed(owned);
  const sent = [];
  let reads = 0;
  f.start({
    getConversation: async () => { reads++; return { id: owned, state: { runState: idle } }; },
    sendCompact: async () => { f.user(owned, '/compact'); f.checkpoint(owned); return { status: 'ok' }; },
    sendResume: async ({ attemptNo }) => {
      sent.push({ attemptNo, sentAtMs: f.job().resumeAttempt.sentAtMs });
      throw Object.assign(new Error('delivery unknown'), { code: 'ECONNRESET' });
    },
    resumeInNewConversation: assert.fail,
  });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.model(owned);
  await until(() => f.job().phase === 'failed');
  assert.equal(f.job().reason, 'source_resume_exhausted');
  assert.equal(f.job().executionConversationId, owned);
  assert.deepEqual(sent.map(attempt => attempt.attemptNo), [1, 2, 3]);
  assert.ok(sent[1].sentAtMs - sent[0].sentAtMs >= timing.retryMs[0]);
  assert.ok(sent[2].sentAtMs - sent[1].sentAtMs >= timing.retryMs[1]);
  assert.ok(f.job().finishedAtMs - sent[2].sentAtMs >= timing.quietMs);
  assert.equal(f.job().sourceProgress.abnormalMs, 0);
  const finalReadCount = reads;
  await sleep(90);
  assert.equal(reads, finalReadCount);
  assert.match(await f.status(owned), /原地续跑已达重试上限.*原地续跑 3 次.*最后核对/);
});

test('two compact misses wait for quiet and fresh reads before starting fallback', async t => {
  const f = await fixture(t);
  f.seed(owned);
  const compacts = [];
  let handovers = 0;
  let readsFail = false;
  f.start({
    getConversation: async () => {
      if (readsFail) throw rpc(500);
      return { id: owned, state: { runState: idle } };
    },
    sendCompact: async () => {
      compacts.push(f.job().compactAttempt.sentAtMs);
      readsFail = compacts.length === 1;
      throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
    },
    resumeInNewConversation: async ({ conversationId, ticket, state, evidence }) => {
      handovers++;
      assert.equal(conversationId, owned);
      assert.equal(ticket, f.job().ticket);
      assert.equal(state.keep, keep);
      assert.equal((await evidence.readSource()).conversation.id, owned);
      assert.equal(evidence.authorizeWrite(), true);
      return { status: 'exhausted', reason: 'source_model_unavailable' };
    },
    sendResume: async ({ purpose }) => {
      assert.equal(purpose, 'source_model_unavailable');
      f.user(owned, '继续');
      f.model(owned);
      return { status: 'ok' };
    },
  });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.model(owned);
  await until(() => f.job().reason === 'waiting_for_host');
  await sleep(170);
  assert.equal(compacts.length, 1);
  assert.equal(handovers, 0);
  const recoveredAt = Date.now();
  readsFail = false;
  await until(() => f.job().phase === 'completed');
  assert.equal(compacts.length, 2);
  assert.ok(compacts[1] - recoveredAt >= timing.quietMs);
  assert.equal(handovers, 1);
  assert.equal(f.job().reason, 'resumed_by_source_wake');
});

test('the installed HTTP adapter reconciles delayed compact and resume writes', { timeout: 25000 }, async t => {
  const json = (response, status, body) => response.writeHead(status, { 'content-type': 'application/json' })
    .end(JSON.stringify(body));
  const cases = [
    { name: '429 Unconfirmed resume', kind: 'resume', fail: res => json(res, 429, { message: 'Unconfirmed' }) },
    { name: '429 Unconfirmed compact', kind: 'compact', fail: res => json(res, 429, { message: 'Unconfirmed' }) },
    { name: '503 compact', kind: 'compact', fail: res => json(res, 503, { code: 'unavailable' }) },
    { name: '200 compact without native receipt', kind: 'compact', fail: res => json(res, 200, {}) },
    { name: 'partial rejection response', kind: 'resume', fail: res => {
      res.writeHead(429, { 'content-type': 'application/json', 'content-length': '200' });
      res.write('{"code":"resource_exhausted"}', () => res.destroy());
    } },
    { name: 'socket timeout', kind: 'resume', fail: () => {} },
  ];
  for (const { name, kind, fail } of cases) await t.test(name, { timeout: 15000 }, async t => {
    const f = await fixture(t);
    f.seed(owned);
    const posts = { compact: 0, resume: 0 };
    let modelStarts = 0;
    let lateDelivery;
    const server = http.createServer(async (req, res) => {
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      const body = JSON.parse(Buffer.concat(parts));
      if (req.url.endsWith('/GetConversation')) {
        json(res, 200, { conversation: { id: owned, state: { runState: idle } } });
        return;
      }
      const text = body.items[0].text;
      const type = text ? 'resume' : 'compact';
      if (text) assert.equal(text, '继续');
      posts[type]++;
      const deliver = () => {
        f.user(owned, text || '/compact');
        if (text) {
          modelStarts++;
          f.model(owned);
        } else {
          f.checkpoint(owned);
        }
      };
      if (type === kind && posts[type] === 1) {
        lateDelivery = deliver;
        fail(res);
      } else {
        deliver();
        json(res, 200, {});
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    f.closers.push(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    Object.assign(f.env, { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${server.address().port}`, ANTIGRAVITY_CSRF_TOKEN: 'fixture-only' });
    f.start({ timing: { ...timing, quietMs: 550, retryMs: [650, 950], phaseDeadlineMs: 14000 } });
    assert.equal((await f.compact(owned)).content[0].text, queued);
    f.model(owned);
    const waiting = kind === 'compact' ? 'waiting_for_checkpoint' : 'waiting_for_resume_input';
    await until(() => f.job().reason === waiting, 11500);
    await sleep(100);
    assert.equal(posts[kind], 1);
    assert.equal(modelStarts, 0);
    lateDelivery();
    await until(() => f.job().phase === 'completed');
    assert.deepEqual(posts, { compact: 1, resume: 1 });
    assert.equal(modelStarts, 1);
  });
});

test('a late source checkpoint cannot switch a fallback already in progress to source resume', async t => {
  const f = await fixture(t);
  f.seed(owned);
  let compacts = 0;
  let handovers = 0;
  let exhausted = false;
  const purposes = [];
  f.start({
    getConversation: async () => ({ id: owned, state: { runState: idle } }),
    sendCompact: async () => {
      compacts++;
      if (compacts === 1) f.user(owned, '/compact');
      throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
    },
    resumeInNewConversation: async () => {
      handovers++;
      return exhausted ? { status: 'exhausted', reason: 'source_model_unavailable' } : { status: 'waiting' };
    },
    sendResume: async ({ purpose }) => {
      purposes.push(purpose);
      f.user(owned, '继续');
      f.model(owned);
      return { status: 'ok' };
    },
  });
  await f.compact(owned);
  f.model(owned);
  await until(() => handovers > 0);
  assert.equal(compacts, 2);
  f.checkpoint(owned);
  await sleep(100);
  assert.deepEqual(purposes, []);
  exhausted = true;
  await until(() => f.job().phase === 'completed');
  assert.deepEqual(purposes, ['source_model_unavailable']);
  assert.equal(f.job().checkpointStepIndex, undefined);
});

test('an installed Stop hook records scoped cancellation or failure for a source send', async t => {
  for (const terminationReason of ['ERROR', 'USER_CANCELED']) await t.test(terminationReason, async t => {
    const f = await fixture(t);
    f.seed(owned);
    const delivered = [];
    f.start({
      timing: { ...timing, retryMs: [1650, 2100] },
      getConversation: async () => ({ id: owned, state: { runState: idle } }),
      sendCompact: async () => { f.user(owned, '/compact'); f.checkpoint(owned); return { status: 'ok' }; },
      sendResume: async ({ attemptNo }) => {
        const text = '继续';
        delivered.push({ text, stepIndex: f.user(owned, text) });
        if (attemptNo === 2) f.model(owned);
        return { status: 'ok' };
      },
      resumeInNewConversation: assert.fail,
    });
    await f.compact(owned);
    f.model(owned);
    await until(() => f.job().reason === 'waiting_for_new_turn');
    const transcriptPath = core.readAppCompactTranscript({ conversationId: owned, env: f.env }).path;
    const hook = fields => execFileSync(process.execPath,
      [path.join(f.installed.targetRoot, 'hooks', 'hook-runner.mjs'), '--event', 'Stop'], {
        input: JSON.stringify({ conversationId: owned, transcriptPath, lastUserInput: delivered[0].text, fullyIdle: true,
          terminationReason, ...fields }),
        encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot, ...f.env },
        cwd: f.homeDir, timeout: 4000, windowsHide: true,
      }).trim();
    assert.equal(hook({ fullyIdle: false }), '{}');
    assert.equal(hook({ transcriptPath: path.join(f.homeDir, 'other.jsonl') }), '{}');
    assert.equal(hook({ lastUserInput: 'ordinary user message' }), '{}');
    assert.equal(f.job().resumeStops, undefined);
    assert.equal(hook({}), '{}');
    const cancelled = terminationReason === 'USER_CANCELED';
    await until(() => f.job().phase === (cancelled ? 'cancelled' : 'completed'));
    assert.deepEqual(f.job().resumeStops, [{
      stepIndex: delivered[0].stepIndex, attemptNo: 1, outcome: cancelled ? 'cancelled' : 'failed',
    }]);
    assert.equal(delivered.length, cancelled ? 1 : 2);
  });
});

test('an identifier-free Stop settles the second source resume after a rejected first input', async t => {
  for (const terminationReason of ['USER_CANCELED', 'ERROR']) await t.test(terminationReason, async t => {
    const f = await fixture(t);
    f.seed(owned);
    const sent = [];
    const cancelled = terminationReason === 'USER_CANCELED';
    f.start({
      getConversation: async () => ({ id: owned, state: { runState: idle } }),
      sendCompact: async () => { f.user(owned, '/compact'); f.checkpoint(owned); return { status: 'ok' }; },
      sendResume: async ({ attemptNo }) => {
        const stepIndex = f.user(owned, '继续', attemptNo === 1 ? 'REJECTED' : 'DONE');
        sent.push({ attemptNo, stepIndex });
        if (attemptNo === 2) {
          const transcriptPath = core.readAppCompactTranscript({ conversationId: owned, env: f.env }).path;
          execFileSync(process.execPath, [path.join(f.installed.targetRoot, 'hooks', 'hook-runner.mjs'), '--event', 'Stop'], {
            input: JSON.stringify({ conversationId: owned, transcriptPath, fullyIdle: true, terminationReason, lastUserInput: '继续' }),
            env: { SystemRoot: process.env.SystemRoot, ...f.env }, cwd: f.homeDir, timeout: 4000, windowsHide: true,
          });
        }
        if (attemptNo === 3) f.model(owned);
        return { status: 'ok' };
      },
      resumeInNewConversation: assert.fail,
    });
    assert.equal((await f.compact(owned)).content[0].text, queued);
    f.model(owned);
    await until(() => f.job().finishedAtMs !== undefined);
    assert.equal(f.job().phase, cancelled ? 'cancelled' : 'completed');
    assert.equal(f.job().reason, cancelled ? 'turn_aborted' : 'resumed_in_place');
    assert.deepEqual(f.job().resumeStops, [{
      stepIndex: sent[1].stepIndex, attemptNo: 2, outcome: cancelled ? 'cancelled' : 'failed',
    }]);
    if (cancelled) await sleep(timing.retryMs[1] + timing.quietMs);
    assert.deepEqual(sent.map(({ attemptNo }) => attemptNo), cancelled ? [1, 2] : [1, 2, 3]);
  });
});

const refuseConnection = async () => {
  throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
};

test('source wake retries twice and terminates after the third delivery', async t => {
  const f = await fixture(t);
  f.seed(owned);
  const wakes = [];
  f.start({
    getConversation: async () => ({ id: owned, state: { runState: idle } }),
    sendCompact: refuseConnection,
    resumeInNewConversation: async () => ({ status: 'wake', reason: 'source_model_unavailable' }),
    sendResume: async ({ purpose, attemptNo, authorizeWrite }) => {
      assert.equal(authorizeWrite(), true);
      const { sourceWakeAttempt } = f.job();
      const status = attemptNo < 3 ? 'REJECTED' : 'DONE';
      const text = '继续';
      wakes.push({ text, purpose, ...sourceWakeAttempt, step: f.user(owned, text, status) });
      if (status === 'DONE') f.model(owned);
      return { status: 'ok' };
    },
  });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.model(owned);
  await until(() => f.job().phase === 'completed');
  assert.equal(f.job().reason, 'resumed_by_source_wake');
  assert.deepEqual(wakes.map(attempt => attempt.purpose), Array(3).fill('source_model_unavailable'));
  assert.deepEqual(wakes.map(attempt => attempt.attemptNo), [1, 2, 3]);
  for (let i = 1; i < wakes.length; i++) {
    assert.ok(wakes[i].sentAtMs - wakes[i - 1].sentAtMs >= timing.retryMs[i - 1]);
    assert.equal(wakes[i].watermark, wakes[i - 1].step);
  }
  assert.match(await f.status(owned), /已确认原会话唤醒.*原会话唤醒 3 次/);
});

test('late receipt of the second wake is independent of the first rejected input', async t => {
  const f = await fixture(t);
  f.seed(owned);
  let wakes = 0;
  f.start({
    timing: { ...timing, retryMs: [90, 390] },
    getConversation: async () => ({ id: owned, state: { runState: idle } }),
    sendCompact: refuseConnection,
    resumeInNewConversation: async () => ({ status: 'wake', reason: 'source_model_unavailable' }),
    sendResume: async () => {
      if (++wakes === 1) {
        f.user(owned, '继续', 'REJECTED');
        return { status: 'ok' };
      }
      throw Object.assign(new Error('lost reply after possible delivery'), { code: 'ECONNRESET' });
    },
  });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.model(owned);
  await until(() => wakes === 2 && f.job().reason === 'waiting_for_resume_input');
  assert.equal(f.job().sourceWakeAttempt.outcome, 'unknown');
  await sleep(175);
  assert.equal(wakes, 2);
  f.user(owned, '继续');
  f.model(owned);
  await until(() => f.job().phase === 'completed');
  assert.equal(wakes, 2);
});

test('legacy unmarked wake inputs remain attributable after a worker takes over', async t => {
  const f = await fixture(t);
  f.seed(owned);
  let runState = running;
  const worker = f.start({
    getConversation: async () => ({ id: owned, state: { runState } }),
    sendResume: assert.fail,
  });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  const { ticket, opRef, armedAtStepIndex } = f.job();
  const purpose = 'source_model_unavailable';
  f.user(owned, `【压缩开关 · 自动续跑】 ref=${opRef}。原模型暂时无法新建会话，请在本会话继续当前任务。`);
  f.model(owned);
  assert.equal(core.updateAppCompactJob({ conversationId: owned, ticket, owner: worker.owner, env: f.env, update: () => ({
    phase: 'source_wake', sourceWakeAttempt: {
      count: 1, deliveryPolicy: 1, outcome: 'unknown', firstWatermark: armedAtStepIndex, watermark: armedAtStepIndex, purpose,
    },
  }) }).status, 'ok');
  runState = idle;
  await until(() => f.job().phase === 'completed');
  assert.equal(f.job().reason, 'resumed_by_source_wake');
});

test('an accepted ticket survives temporary 404 and wrong IDs, then records definite source archival', async t => {
  const f = await fixture(t);
  f.seed(owned);
  let reads = 0;
  let writes = 0;
  let readSource = () => ({ id: owned, state: { runState: running } });
  f.start({
    getConversation: async () => { reads++; return readSource(); },
    sendCompact: async () => { writes++; return { status: 'ok' }; },
  });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  const { ticket } = f.job();
  readSource = () => { throw rpc(404); };
  await until(() => f.job().reason === 'waiting_for_host');
  const beforeMismatch = reads;
  readSource = () => ({ id: 'foreign-conversation', annotations: { archived: true } });
  await until(() => reads >= beforeMismatch + 2);
  assert.equal(f.job().ticket, ticket);
  assert.equal(f.job().finishedAtMs, undefined);
  readSource = () => ({ id: owned, state: { runState: running } });
  await until(() => f.job().reason === 'waiting_for_idle');
  readSource = () => ({ id: owned, state: { runState: idle }, annotations: { archived: true } });
  await until(() => f.job().finishedAtMs !== undefined);
  assert.equal(f.job().phase, 'cancelled');
  assert.equal(f.job().reason, 'source_archived');
  assert.equal(f.job().nextCheckAtMs, null);
  assert.equal(writes, 0);
  assert.match(await f.status(owned), /原会话已归档/);
});

test('an empty queue makes no host reads and a native cancellation stops polling even during 404', async t => {
  const f = await fixture(t);
  f.seed(owned);
  let reads = 0;
  let missing = false;
  const dependencies = { getConversation: async () => {
    reads++;
    if (missing) throw rpc(404);
    return { id: owned, state: { runState: running } };
  } };
  const worker = f.start(dependencies);
  await sleep(90);
  assert.equal(reads, 0);
  assert.equal((await f.compact(owned)).content[0].text, queued);
  missing = true;
  await until(() => f.job().reason === 'waiting_for_host');
  f.add(owned, { source: 'SYSTEM', type: 'TURN_ABORTED', status: 'DONE' });
  await until(() => f.job().finishedAtMs !== undefined);
  assert.equal(f.job().phase, 'cancelled');
  assert.equal(f.job().reason, 'turn_aborted');
  assert.equal(f.job().nextCheckAtMs, null);
  const readsAtEnd = reads;
  await worker.close();
  f.start(dependencies);
  await sleep(90);
  assert.equal(reads, readsAtEnd);
});

test('integrated fallback creates an empty successor and sends task text only after binding', async t => {
  const f = await fixture(t);
  f.seed(owned);
  const target = 'new-native';
  const projectId = 'test-project';
  const source = { id: owned, annotations: { title: '测试源窗口' }, state: { runState: idle },
    metadata: { projectId, modelSelector: 'flash_lite' } };
  let successor;
  const creates = [];
  const taskWrites = [];
  const compactWrites = [];
  const updates = [];
  const server = http.createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const body = JSON.parse(Buffer.concat(parts));
    const method = req.url.split('/').at(-1);
    if (method === 'GetConversation') {
      const conversation = body.conversationId === owned ? source : successor;
      res.end(JSON.stringify({ conversation }));
    } else if (method === 'CreateConversation') {
      creates.push(body);
      assert.equal(body.prompt, undefined);
      successor = { id: target, state: { runState: idle }, metadata: {
        projectId, modelSelector: 'flash_lite', tags: body.tags,
      } };
      res.end(JSON.stringify({ conversation: successor }));
    } else if (method === 'ListConversations') {
      res.end(JSON.stringify({ conversations: successor ? [successor] : [] }));
    } else if (method === 'SendUserCascadeMessage') {
      if (body.items[0].text) {
        assert.equal(f.job().executionConversationId, target);
        assert.equal(body.cascadeId, target);
        assert.equal(successor.state.runState, idle);
        assert.equal(f.job().newConversationId, undefined);
        taskWrites.push(body.items[0].text);
        f.user(target, body.items[0].text);
        successor.state.runState = running;
      } else {
        assert.equal(body.cascadeId, owned);
        compactWrites.push(body);
        f.user(owned, '/compact');
      }
      res.end('{}');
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
  f.start();
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.model(owned);
  await until(() => taskWrites.length === 1);
  assert.equal(f.job().executionConversationId, target);
  assert.equal(f.job().newConversationId, undefined);
  assert.equal(updates.length, 0);
  f.model(target);
  successor.state.runState = idle;
  const finished = await until(() => {
    const job = f.job();
    return job.finishedAtMs !== undefined && job;
  });
  assert.equal(finished.phase, 'completed', finished.reason);
  assert.equal(finished.newConversationId, target);
  assert.equal(finished.resumeAttempt, undefined);
  assert.equal(compactWrites.length, 2);
  assert.equal(creates.length, 1);
  assert.equal(creates[0].projectId, projectId);
  assert.equal(creates[0].model, 'flash_lite');
  assert.doesNotMatch(taskWrites[0], /\b(?:source|ref|attempt)=/);
  assert.equal(taskWrites[0].split(keep).length - 1, 1);
  assert.equal(taskWrites[0].split(continuePrompt).length - 1, 1);
  assert.ok(taskWrites[0].includes(goal));
  assert.deepEqual(updates, [{ conversationId: owned, annotations: { title: '测试源窗口（已交接）' } }]);
});

function issueWithoutReceipt(f) {
  const transcript = core.readAppCompactTranscript({ conversationId: owned, env: f.env });
  const nowMs = Date.now();
  const state = core.loadSessionState(owned, f.env, 'antigravity');
  state.keep = keep;
  state.keepUpdatedAt = new Date(nowMs).toISOString();
  state.pendingCompact = {
    host: 'antigravity', cardAction: 'app_auto_compact', createdAtMs: nowMs, armedAtStepIndex: transcript.lastStepIndex,
  };
  return core.issueAppCompactJob({
    conversationId: owned, state, transcript, receiptRequired: true, env: f.env, nowMs,
    beforeIssue: () => core.saveSessionState(owned, state, f.env, 'antigravity', nowMs),
  });
}

const journalFile = (f, job = f.job()) => path.join(core.appCompactDirectory(f.env), `${job.conversationId}.${job.ticket}.json`);
const stopOwner = (f, job = f.job()) => core.writeJsonAtomically(journalFile(f, job), {
  ...job, owner: { ...job.owner, pid: 2147483647, instanceId: 'stopped-fixture-owner' },
});

test('an abandoned unconfirmed receipt expires without a task write', async t => {
  const f = await fixture(t);
  f.seed(owned);
  const job = issueWithoutReceipt(f);
  f.model(owned);
  let writes = 0;
  f.start({
    timing: { ...timing, receiptDeadlineMs: 250 },
    getConversation: async () => ({ id: owned, state: { runState: idle } }),
    sendCompact: async () => { writes++; return { status: 'ok' }; },
  });
  await until(() => f.job().acceptedAtMs !== undefined);
  assert.equal(f.job().receiptConfirmedAtMs, undefined);
  await until(() => f.job().finishedAtMs !== undefined);
  assert.equal(f.job().ticket, job.ticket);
  assert.equal(f.job().reason, 'receipt_expired');
  assert.equal(writes, 0);
});

test('MCP waking before the worker declines an expired initial receipt without host writes', async t => {
  const receiptDeadlineMs = 120_000;
  let clockOffset = 0;
  let f;
  f = await fixture(t, { nowMs: () => {
    const job = f?.job();
    if (!clockOffset && job?.acceptedAtMs !== undefined && job.receiptConfirmedAtMs === undefined) {
      clockOffset = receiptDeadlineMs + 1000;
    }
    return Date.now() + clockOffset;
  } });
  f.seed(owned);
  const h = await fixtureHost(f);
  h.source.state.runState = running;
  h.handlers.SendUserCascadeMessage = ({ items }, response) => {
    if (items[0].text) {
      f.user(owned, items[0].text);
      f.model(owned);
    } else {
      f.user(owned, '/compact');
      f.checkpoint(owned);
    }
    h.reply(response, 200, {});
  };
  f.start({ timing: { ...timing, nowMs: () => Date.now() + clockOffset, pollMs: 60,
    anomalyBudgetMs: 360_000, phaseDeadlineMs: 720_000, receiptDeadlineMs, pickupDeadlineMs: 360_000,
  } });

  const reply = await f.compact(owned);
  const atReply = f.job();
  h.source.state.runState = idle;
  f.model(owned);
  await until(() => f.job().finishedAtMs !== undefined);
  await sleep(120);

  assert.ok(atReply.acceptedAtMs < atReply.createdAtMs + receiptDeadlineMs);
  assert.equal(reply.content[0].text, unavailable);
  assert.equal(reply.structuredContent.appStatus, 'unavailable');
  assert.equal(reply.structuredContent.reason, 'receipt_expired');
  assert.equal(atReply.phase, 'cancelled');
  assert.equal(atReply.reason, 'receipt_expired');
  assert.ok(atReply.finishedAtMs >= atReply.createdAtMs + receiptDeadlineMs);
  assert.equal(atReply.receiptConfirmedAtMs, undefined);
  assert.equal(f.job().workStartedAtMs, undefined);
  assert.deepEqual(h.calls.filter(({ method }) => ['CreateConversation', 'SendUserCascadeMessage', 'UpdateConversation'].includes(method)), []);
});

test('a confirmed ticket that loses its worker before pickup ages out across restart', async t => {
  const f = await fixture(t);
  f.seed(owned);
  const job = issueWithoutReceipt(f);
  const owner = core.createAppCompactOwner();
  const key = { conversationId: owned, ticket: job.ticket, env: f.env };
  assert.equal(core.claimAppCompactJob({ ...key, owner }).status, 'ok');
  assert.equal(core.updateAppCompactJob({ ...key, owner, update: () => ({
    acceptedAtMs: Date.now(), acceptedInstanceId: owner.instanceId,
  }) }).status, 'ok');
  assert.equal(core.settleAppCompactReceipt(key).status, 'ok');
  stopOwner(f);
  let reads = 0;
  f.start({
    timing: { ...timing, pickupDeadlineMs: 300, nowMs: () => Date.now() + 500 },
    getConversation: async () => { reads++; return { id: owned, state: { runState: idle } }; },
  });
  await until(() => f.job().finishedAtMs !== undefined);
  assert.equal(f.job().reason, 'pickup_expired');
  assert.equal(f.job().workStartedAtMs, undefined);
  assert.equal(reads, 0);
});

test('host loss consumes a cumulative anomaly budget across recovery and restart', async t => {
  const f = await fixture(t);
  f.seed(owned);
  let elapsed = 0;
  let missing = false;
  const dependencies = {
    timing: { ...timing, anomalyBudgetMs: 400, nowMs: () => Date.now() + elapsed },
    getConversation: async () => {
      if (missing) throw rpc(404);
      return { id: owned, state: { runState: idle } };
    },
    sendCompact: async () => ({ status: 'ok' }),
  };
  const first = f.start(dependencies);
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.model(owned);
  await until(() => f.job().compactAttempt?.count === 1);
  missing = true;
  await until(() => f.job().reason === 'waiting_for_host');
  elapsed += 185;
  await until(() => f.job().sourceProgress.abnormalMs >= 185);
  missing = false;
  await until(() => f.job().reason === 'waiting_for_checkpoint' && f.job().sourceProgress.abnormalSinceMs == null);
  missing = true;
  await until(() => f.job().reason === 'waiting_for_host');
  await first.close();
  stopOwner(f);
  elapsed += 230;
  f.start(dependencies);
  await until(() => f.job().phase === 'failed');
  assert.equal(f.job().reason, 'waiting_for_host');
  assert.equal(f.job().compactAttempt.count, 1);
  assert.ok(f.job().sourceProgress.abnormalMs >= 400);
});

test('the global deadline survives restart and expires even while the source is busy', async t => {
  const f = await fixture(t);
  f.seed(owned);
  let elapsed = 0;
  let writes = 0;
  const dependencies = {
    timing: { ...timing, ticketDeadlineMs: 420, nowMs: () => Date.now() + elapsed },
    getConversation: async () => ({ id: owned, state: { runState: running } }),
    sendCompact: async () => { writes++; return { status: 'ok' }; },
  };
  const first = f.start(dependencies);
  assert.equal((await f.compact(owned)).content[0].text, queued);
  await until(() => f.job().reason === 'waiting_for_idle');
  const ticket = f.job().ticket;
  await first.close();
  stopOwner(f);
  elapsed += 500;
  f.start(dependencies);
  await until(() => f.job().phase === 'failed');
  assert.equal(f.job().ticket, ticket);
  assert.equal(f.job().reason, 'ticket_deadline');
  assert.equal(writes, 0);
});

test('a phase deadline expires before another source write even with global budget remaining', async t => {
  const f = await fixture(t);
  f.seed(owned);
  let elapsed = 0;
  let writes = 0;
  let runState = running;
  f.start({
    timing: { ...timing, phaseDeadlineMs: 220, nowMs: () => Date.now() + elapsed },
    getConversation: async () => ({ id: owned, state: { runState } }),
    sendCompact: async () => { writes++; return { status: 'ok' }; },
  });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  await until(() => f.job().reason === 'waiting_for_idle');
  f.model(owned);
  runState = idle;
  elapsed += 250;
  await until(() => f.job().phase === 'failed');
  assert.equal(f.job().sourceProgress.stage, 'waiting');
  assert.equal(f.job().reason, 'waiting_for_idle');
  assert.equal(writes, 0);
});
test('an old native step update and a sampling gap each restart quiet observation', async t => {
  const f = await fixture(t);
  f.seed(owned);
  let elapsed = 0;
  let sends = 0;
  f.start({
    timing: { ...timing, quietMs: 340, observationGapMs: 100, nowMs: () => Date.now() + elapsed },
    getConversation: async () => ({ id: owned, state: { runState: idle } }),
    sendCompact: async () => { sends++; return { status: 'ok' }; },
  });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.model(owned);
  await until(() => f.job().quiet);
  const baseline = f.job().quiet;
  f.add(owned, { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'COMPLETED' });
  await until(() => f.job().quiet?.signature !== baseline.signature && f.job().quiet);
  const changed = f.job().quiet;
  assert.ok(changed.sinceMs > baseline.sinceMs);
  elapsed += 180;
  await until(() => f.job().quiet?.sinceMs >= changed.sinceMs + 180);
  assert.equal(f.job().quiet.signature, changed.signature);
  assert.equal(sends, 1);
});

test('a prior target with ambiguous delivery blocks a new ticket until a passive host check settles it', async t => {
  const f = await fixture(t);
  f.seed(owned);
  const targetId = 'maybe-running-target';
  let checks = 0;
  let targetSettled = false;
  f.start({
    getConversation: async () => ({ id: owned, state: { runState: idle } }),
    sendCompact: refuseConnection,
    sendResume: assert.fail,
    resumeInNewConversation: async ({ ticket, evidence }) => {
      const key = { conversationId: owned, ticket, owner: evidence.owner, env: f.env };
      const { opRef } = f.job();
      assert.equal(core.updateAppCompactJob({ ...key, update: () => ({ createIntent: { mode: 'empty', opRef } }) }).status, 'ok');
      assert.equal(core.selectAppCompactExecution({ ...key, executionConversationId: targetId }).status, 'ok');
      assert.equal(core.updateAppCompactJob({ ...key, update: () => ({
        targetAttempt: { count: 1, attempts: [{ count: 1, outcome: 'unknown', watermark: -1 }] },
      }) }).status, 'ok');
      return { status: 'exhausted', reason: 'target_delivery_exhausted' };
    },
    readTargetResolution: async ({ job }) => {
      checks++;
      assert.equal(job.executionConversationId, targetId);
      return { status: targetSettled ? 'settled' : 'waiting', newConversationId: targetId };
    },
  });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.model(owned);
  await until(() => f.job().phase === 'failed');
  const oldTicket = f.job().ticket;
  assert.equal(checks, 0);
  const blocked = await f.compact(owned, { keep: '新任务' });
  assert.equal(blocked.content[0].text, unavailable);
  assert.equal(blocked.structuredContent.reason, 'prior_target_unresolved');
  assert.equal(blocked.structuredContent.targetId, targetId);
  assert.equal(f.job().ticket, oldTicket);
  assert.equal(checks, 1);
  targetSettled = true;
  assert.equal((await f.compact(owned, { keep: '新任务' })).content[0].text, queued);
  assert.notEqual(f.job().ticket, oldTicket);
  assert.equal(checks, 2);
});

test('an expired confirmed ticket with an exited worker cannot acknowledge a fresh MCP request', async t => {
  let clockOffset = 0;
  const f = await fixture(t, { nowMs: () => Date.now() + clockOffset });
  f.seed(owned);
  const h = await fixtureHost(f);
  h.source.state.runState = running;
  const worker = await launchFixtureWorker(f);
  assert.equal((await f.compact(owned)).content[0].text, queued);
  await until(() => f.job().workStartedAtMs !== undefined);
  const old = f.job();
  await worker.stop();
  clockOffset = 46 * 60000;

  const revision = read(f.installed.manifestPath).env.COMPACT_SWITCH_SIDECAR_REV;
  const fresh = await f.compact(owned, { keep: '独立的新请求' });
  assert.equal(fresh.content[0].text, unavailable);
  assert.equal(fresh.structuredContent.reason, 'executor_not_ready');
  assert.notEqual(f.job().ticket, old.ticket);
  assert.equal(f.job().state.keep, '独立的新请求');
  assert.equal(f.job().receiptConfirmedAtMs, undefined);
  assert.equal(f.job().phase, 'cancelled');
  const expired = read(journalFile(f, old));
  assert.equal(expired.reason, 'ticket_deadline');
  assert.ok(expired.finishedAtMs >= old.createdAtMs + 45 * 60000);
  assert.notEqual(read(f.installed.manifestPath).env.COMPACT_SWITCH_SIDECAR_REV, revision);

  const checked = h.calls.length;
  await launchFixtureWorker(f, clockOffset);
  await sleep(80);
  assert.equal(h.calls.length, checked);
});

test('a confirmed request stays queued during lost permission while an actual refusal never sends later', async t => {
  const f = await fixture(t);
  const denied = 'unaccepted-while-disabled';
  f.seed(owned);
  f.seed(denied);
  const h = await fixtureHost(f);
  h.conversations.set(denied, fixtureConversation(denied));
  h.source.state.runState = running;
  const writes = [];
  h.handlers.SendUserCascadeMessage = ({ cascadeId, items }, response) => {
    writes.push({ id: cascadeId, kind: items[0].text ? 'resume' : 'compact' });
    if (items[0].text) { f.user(cascadeId, items[0].text); f.model(cascadeId); }
    else { f.user(cascadeId, '/compact'); f.checkpoint(cascadeId); }
    h.reply(response, 200, {});
  };
  f.start();
  assert.equal((await f.compact(owned)).content[0].text, queued);
  const first = f.job();
  const enabled = fs.readFileSync(f.config);
  f.disable();
  const merged = await f.compact(owned);
  const refused = await f.compact(denied);
  assert.equal(merged.content[0].text, queued);
  assert.equal(f.job().ticket, first.ticket);
  assert.equal(refused.content[0].text, unavailable);
  assert.equal(refused.structuredContent.reason, 'disabled');
  assert.equal(f.job(denied).phase, 'cancelled');
  assert.equal(f.job(denied).receiptConfirmedAtMs, undefined);
  assert.deepEqual(writes, []);

  fs.writeFileSync(f.config, enabled);
  f.model(denied);
  f.model(owned);
  h.source.state.runState = idle;
  await until(() => f.job().phase === 'completed');
  assert.equal(f.job().ticket, first.ticket);
  assert.equal(f.job(denied).phase, 'cancelled');
  assert.deepEqual(writes, [{ id: owned, kind: 'compact' }, { id: owned, kind: 'resume' }]);
});

test('RPC IDLE is insufficient while the latest native planner is still running', async t => {
  const f = await fixture(t);
  f.seed(owned);
  const h = await fixtureHost(f);
  let compactWrites = 0;
  const taskWrites = [];
  h.handlers.SendUserCascadeMessage = ({ cascadeId, items }, response) => {
    assert.equal(cascadeId, owned);
    const text = items[0].text;
    if (!text) {
      compactWrites++;
      f.user(owned, '/compact');
      f.checkpoint(owned);
    } else {
      taskWrites.push(text);
      if (taskWrites.length === 1) {
        f.user(owned, text);
        f.add(owned, { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING', model: 'flash_lite' });
        // A finished tool result does not finish the running planner.
        f.add(owned, { source: 'SYSTEM', type: 'TOOL_RESULT', status: 'DONE' });
      }
    }
    h.reply(response, 200, {});
  };
  f.start({ timing: { ...timing, anomalyBudgetMs: 450 } });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.model(owned);
  await until(() => taskWrites.length && f.job().reason === 'waiting_for_idle');
  assert.equal(h.source.state.runState, idle);
  assert.equal(f.job().quiet, null);
  await sleep(timing.retryMs[1] + 70);
  assert.equal(taskWrites.length, 1);
  assert.ok(f.job().sourceProgress.abnormalMs >= timing.retryMs[0]);
  await until(() => f.job().phase === 'failed');
  assert.equal(f.job().reason, 'waiting_for_idle');
  assert.equal(compactWrites, 1);
  assert.equal(taskWrites.length, 1);
});

test('a queued second input does not release an earlier running source planner', async t => {
  const f = await fixture(t);
  f.seed(owned);
  const h = await fixtureHost(f);
  const prompts = [];
  h.handlers.SendUserCascadeMessage = ({ items }, response) => {
    const text = items[0].text;
    if (!text) {
      f.user(owned, '/compact');
      f.checkpoint(owned);
      return h.reply(response, 200, {});
    }
    prompts.push(text);
    return h.reply(response, 429, { message: 'Unconfirmed' });
  };
  f.start({ timing: { ...timing, anomalyBudgetMs: 600 } });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.model(owned);
  await until(() => prompts.length === 2 && f.job().resumeAttempt.attempts[1].outcome === 'unknown');
  f.add(owned, { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: prompts[0], status: 'DONE', turn_id: 'turn-one' });
  f.add(owned, { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'RUNNING', turn_id: 'turn-one' });
  f.add(owned, { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: prompts[1], status: 'DONE', turn_id: 'turn-two' });
  const native = core.readAppCompactTranscript({ conversationId: owned, env: f.env });
  assert.equal(h.source.state.runState, idle);
  assert.equal(core.appCompactNativeActive(native), true);
  await until(() => f.job().finishedAtMs !== undefined);
  assert.equal(f.job().phase, 'failed');
  assert.equal(f.job().reason, 'waiting_for_idle');
  assert.equal(prompts.length, 2);
});

test('write authorization rejects native activity arriving after the fresh IDLE RPC', async t => {
  const f = await fixture(t);
  f.seed(owned);
  const h = await fixtureHost(f);
  let written = 0;
  h.handlers.SendUserCascadeMessage = ({ cascadeId, items }, response) => {
    if (items[0].text) written++;
    else { f.user(cascadeId, '/compact'); f.checkpoint(cascadeId); }
    h.reply(response, 200, {});
  };
  let deniedAfterRead = false;
  f.start({
    timing: { ...timing, anomalyBudgetMs: 280 },
    sendResume: async key => {
      assert.equal(key.authorizeWrite(), true);
      f.add(owned, { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING', model: 'flash_lite' });
      const result = await core.sendAppCompactResume(key);
      deniedAfterRead = result.status === 'write_unauthorized';
      return result;
    },
  });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.model(owned);
  await until(() => deniedAfterRead);
  await until(() => f.job().phase === 'failed');
  assert.equal(h.source.state.runState, idle);
  assert.equal(written, 0);
  assert.equal(f.job().resumeAttempt.count, 1);
  assert.equal(f.job().resumeAttempt.outcome, 'not_sent');
});

test('an earlier success retains the location of every later unconfirmed delivery', async t => {
  for (const fromPredecessor of [false, true]) {
    await t.test(fromPredecessor ? 'a successor requests its next ticket' : 'the source requests its next ticket', async t => {
      const f = await fixture(t);
      f.seed(owned);
      const h = await fixtureHost(f);
      const destination = fromPredecessor ? 'successor' : owned;
      const originalPrompts = [];
      const active = new Set();
      const pending = new Map();
      const started = [];
      let maximum = 0;
      let creates = 0;
      let original;
      const task = { keep: '继续这项合成任务', goal: '一个任务只在一个会话开工' };
      function begin(id, text, withTool = false) {
        assert.equal(active.has(id), false);
        active.add(id);
        maximum = Math.max(maximum, active.size);
        f.user(id, text);
        if (withTool) f.model(id, true);
        else f.add(id, { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING', model: 'flash_lite' });
        h.conversations.get(id).state.runState = running;
        started.push({ id, text });
      }
      function end(id) {
        assert.equal(active.delete(id), true);
        f.model(id);
        h.conversations.get(id).state.runState = idle;
        const next = pending.get(id);
        if (next) {
          pending.delete(id);
          begin(id, next);
        }
      }
      h.handlers.CreateConversation = (body, response) => {
        const id = creates++ === 0 && fromPredecessor ? destination : 'unexpected-successor';
        const conversation = fixtureConversation(id, body.tags);
        h.conversations.set(id, conversation);
        h.reply(response, 200, { conversation });
      };
      h.handlers.SendUserCascadeMessage = ({ cascadeId, items }, response) => {
        const text = items[0].text;
        if (!text && !fromPredecessor && f.job(cascadeId).ticket === original.ticket) {
          f.user(cascadeId, '/compact');
          f.checkpoint(cascadeId);
          return h.reply(response, 200, {});
        }
        if (!text) return h.reply(response, 429, { code: 'resource_exhausted', message: 'Too many requests' });
        if ((f.job(cascadeId) ?? f.job(owned)).ticket === original.ticket) {
          originalPrompts.push(text);
          return h.reply(response, 429, { message: 'Unconfirmed' });
        }
        begin(cascadeId, text);
        return h.reply(response, 200, {});
      };

      f.start({
        timing: { ...timing, quietMs: 65, retryMs: [150, 260], anomalyBudgetMs: 2500, phaseDeadlineMs: 5500 },
      });
      assert.equal((await f.compact(owned, task)).content[0].text, queued);
      original = f.job();
      f.model(owned);
      const attemptKind = fromPredecessor ? 'targetAttempt' : 'resumeAttempt';
      await until(() => originalPrompts.length === 2 && f.job()[attemptKind]?.attempts[1]?.outcome === 'unknown');
      if (fromPredecessor) {
        assert.equal(originalPrompts[0], originalPrompts[1]);
        assert.doesNotMatch(originalPrompts[0], /\b(?:source|ref|attempt)=/);
      }
      else assert.deepEqual(originalPrompts, ['继续', '继续']);

      begin(destination, originalPrompts[0], true);
      await until(() => fromPredecessor ? f.job().newConversationId === destination : f.job().phase === 'completed');
      assert.equal(f.job()[attemptKind].attempts[1].outcome, 'unknown');
      assert.equal((await f.compact(destination, task)).content[0].text, queued);
      const next = f.job(destination);
      assert.notEqual(next.ticket, original.ticket);
      assert.equal(next.executionConversationId, destination);
      assert.ok(next.routingDependencies.some(row => row.ticket === original.ticket && row.opRef === original.opRef));

      end(destination);
      const delayed = originalPrompts[1];
      if (fromPredecessor) {
        const nextStart = await until(() => started[1]);
        assert.deepEqual(nextStart, { id: destination, text: '继续' });
        pending.set(destination, delayed);
        assert.deepEqual([...active], [destination]);
        end(destination);
      } else {
        // A missing old plain receipt and a new write would be indistinguishable.
        await until(() => f.job(destination).reason === 'waiting_for_resume_input');
        await sleep(190);
        assert.equal(started.length, 1);
        assert.equal(h.calls.filter(call => call.method === 'SendUserCascadeMessage').length, 3);
        begin(destination, delayed);
      }
      assert.equal(started.at(-1).text, delayed);
      await until(() => f.job(destination).reason === 'prior_source_delivery');
      end(destination);
      assert.equal(maximum, 1);
      assert.equal(creates, fromPredecessor ? 1 : 0);
      assert.ok(started.every(event => event.id === destination));

      assert.equal((await f.compact(destination, task)).content[0].text, queued);
      assert.notEqual(f.job(destination).ticket, next.ticket);
      assert.equal(f.job(destination).executionConversationId, undefined);
    });
  }
});

test('a late native receipt only yields an accepted source ticket when its old model starts', async t => {
  for (const outcome of ['rejected', 'received', 'started']) await t.test(outcome, async t => {
    const f = await fixture(t);
    f.seed(owned);
    const h = await fixtureHost(f);
    const oldPrompts = [];
    const newSends = [];
    const task = { keep: 'same preserved task' };
    let original;
    let quietElapsed;
    let creates = 0;
    h.handlers.CreateConversation = (_body, response) => {
      creates++;
      h.reply(response, 404, {});
    };
    h.handlers.SendUserCascadeMessage = ({ cascadeId, items }, response) => {
      const text = items[0].text;
      if (!text && f.job().ticket === original.ticket) {
        f.user(owned, '/compact');
        f.checkpoint(owned);
        return h.reply(response, 200, {});
      }
      if (!text) return h.reply(response, 429, { code: 'resource_exhausted', message: 'Too many requests' });
      if (f.job(owned).ticket === original.ticket) {
        oldPrompts.push(text);
        return h.reply(response, 429, { message: 'Unconfirmed' });
      }
      newSends.push({ cascadeId, text });
      quietElapsed = Date.now() - f.job().priorSourceQuiet?.sinceMs;
      f.user(cascadeId, text);
      f.model(cascadeId);
      return h.reply(response, 200, {});
    };
    const quietMs = 140;
    f.start({ timing: { ...timing, quietMs, anomalyBudgetMs: 1600 } });
    assert.equal((await f.compact(owned, task)).content[0].text, queued);
    original = f.job();
    f.model(owned);
    await until(() => oldPrompts.length === 2 && f.job().resumeAttempt.attempts[1].outcome === 'unknown');
    h.source.state.runState = running;
    f.user(owned, oldPrompts[0]);
    f.model(owned, true);
    await until(() => f.job().phase === 'completed');
    assert.equal((await f.compact(owned, task)).content[0].text, queued);
    const next = f.job();
    assert.notEqual(next.ticket, original.ticket);
    assert.equal(next.executionConversationId, owned);
    f.model(owned);
    h.source.state.runState = idle;
    f.user(owned, oldPrompts[1], outcome === 'rejected' ? 'REJECTED' : 'DONE');
    if (outcome !== 'rejected') {
      await until(() => f.job().priorSourceQuiet);
      assert.equal(f.job().finishedAtMs, undefined);
      assert.equal(h.calls.filter(call => call.method === 'SendUserCascadeMessage').length, 3);
    }
    if (outcome === 'started') {
      f.add(owned, { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING' });
    }
    await until(() => f.job().finishedAtMs !== undefined);
    assert.equal(f.job().executionConversationId, owned);
    assert.equal(creates, 0);
    if (outcome === 'started') {
      assert.equal(f.job().phase, 'cancelled');
      assert.equal(f.job().reason, 'prior_source_delivery');
      assert.deepEqual(newSends, []);
    } else {
      assert.equal(f.job().phase, 'completed');
      assert.deepEqual(newSends, [{ cascadeId: owned, text: '继续' }]);
      if (outcome === 'received') assert.ok(quietElapsed >= quietMs);
    }
  });
});

test('a uniquely rediscovered and archived legacy target releases the next MCP ticket', async t => {
  const f = await fixture(t);
  f.seed(owned);
  const h = await fixtureHost(f);
  h.source.state.runState = running;
  const first = f.start();
  assert.equal((await f.compact(owned)).content[0].text, queued);
  await first.close();
  const old = f.job();
  const tag = 'compact-switch-' + old.opRef;
  const archived = fixtureConversation('legacy-target', [tag]);
  archived.annotations.archived = true;
  h.conversations.set(archived.id, archived);
  const fields = ['version', 'conversationId', 'ticket', 'opRef', 'createdAtMs', 'updatedAtMs', 'armedAtStepIndex', 'state'];
  core.writeJsonAtomically(journalFile(f, old), {
    ...Object.fromEntries(fields.map(field => [field, old[field]])),
    owner: null, phase: 'handover', createIntent: {
      opRef: old.opRef, tag, stage: 'submitted', projectId: h.source.metadata.projectId,
      sourceTitle: h.source.annotations.title, sourceModel: 'flash_lite', model: 'flash_lite', deliveryPolicy: 2,
    },
  });
  f.model(owned);
  h.source.state.runState = idle;
  f.start();
  await until(() => f.job().phase === 'cancelled');
  assert.equal(f.job().reason, 'target_archived');
  assert.equal(f.job().verifiedLegacyTargetId, archived.id);
  assert.ok(h.calls.some(call => call.method === 'GetConversation' && call.body.conversationId === archived.id));

  const later = await f.compact(owned, { keep: '另一个独立任务' });
  assert.equal(later.content[0].text, queued);
  assert.notEqual(f.job().ticket, old.ticket);
  assert.equal(f.job().executionConversationId, undefined);
  assert.ok(h.calls.every(call => ['GetConversation', 'ListConversations'].includes(call.method)));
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
      if (f.job() && core.readAppCompactTranscript({ conversationId: owned, env: f.env }).lastStepIndex === 1) f.model(owned);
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
  await until(() => fs.existsSync(f.hostFile) && read(f.hostFile).pid === first.child.pid, 8000);
  const mcp = spawn(process.execPath, [f.installed.mcpServerPath], {
    cwd: f.homeDir, env: childEnv, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  const mcpExit = once(mcp, 'exit');
  f.closers.push(async () => { mcp.stdin.end(); await mcpExit; });
  const lines = createInterface({ input: mcp.stdout });
  const mcpRequest = async (id, method, params) => {
    const reply = once(lines, 'line', { signal: AbortSignal.timeout(10000) });
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return JSON.parse((await reply)[0]).result;
  };
  await mcpRequest(1, 'initialize', { capabilities: { extensions: {
    'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] },
  } } });
  const saved = await mcpRequest(2, 'tools/call', {
    name: 'compact_switch_status', ...request(owned).params, arguments: { goal, keep },
  });
  assert.deepEqual(saved, { content: [{ type: 'text', text: '已保存' }] });
  const reply = await mcpRequest(3, 'tools/call', {
    name: 'compact_switch_compact', ...request(owned).params, arguments: {},
  });
  assert.deepEqual(reply, {
    content: [{ type: 'text', text: queued }],
    _meta: { 'compact-switch/card-result': { cardAction: 'app_auto_compact', appStatus: 'queued' } },
  });
  assert.equal(f.job().state.goal, goal);
  assert.equal(f.job().state.keep, keep);
  await until(() => compactSocket);
  assert.equal(f.job().compactAttempt.outcome, 'unknown');
  const ticket = f.job().ticket;
  first.child.kill();
  await first.exited;
  const second = start();
  state = idle;
  await until(() => f.job().phase === 'completed', 8000);
  assert.equal(f.job().ticket, ticket);
  assert.equal(f.job().owner.pid, second.child.pid);
  assert.deepEqual(posts, [
    { cascadeId: owned, items: [{ item: { slashCommand: { info: { name: 'compact', type: 1 }, argumentValues: {} } } }] },
    { cascadeId: owned, items: [{ text: '继续' }] },
  ]);
});
