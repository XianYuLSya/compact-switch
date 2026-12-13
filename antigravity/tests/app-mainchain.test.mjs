import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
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
import { appCompactAccess, appRuntimeDigest } from '../src/mcp-runtime.mjs';
import { installAntigravityAppPlugin } from '../install.mjs';

const queued = '停止后自动压缩续跑';
const unavailable = '暂不可用，继续工作稍后再试';
const idle = 'RUN_STATE_IDLE';
const running = 'RUN_STATE_RUNNING';
const owned = 'native-a';
const keep = '  第一行 😀\r\n\t第二行  ';
const continuePrompt = '  继续\n  检查 😀  ';
const goal = '  总目标  ';
const timing = {
  pollMs: 8, resumeCheckMs: 8, quietMs: 55, observationGapMs: 500, retryMs: [110, 180],
  phaseDeadlineMs: 4000, anomalyBudgetMs: 1100, receiptDeadlineMs: 2500, pickupDeadlineMs: 1000,
};
const rpc = (statusCode) => Object.assign(new Error('fake RPC failure'), { statusCode });
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const request = id => ({ params: { _meta: { 'antigravity.google/conversation_id': id } } });
const ui = { clientSupportsMcpUi: true };

async function until(check, timeout = 8000) {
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
  const createRuntime = (runtimeCore = core) => createMcpRuntime(runtimeCore, {
    env, argv: [], cwd: homeDir, appTiming: { coldMs: 1800, readMs: 8, ...appTiming },
  });
  const runtime = createRuntime();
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
  const compact = (conversationId, fields = {}, caller = runtime) => caller.handleToolCall('compact_switch_compact',
    { keep, continuePrompt, goal, ...fields }, request(conversationId), ui);
  const start = dependencies => {
    const worker = startAppAutoCompactWorker({ env, dependencies: { isHost: () => true, timing, ...dependencies } });
    if (worker.started) closers.push(worker.close);
    return worker;
  };
  const status = id => runtime.handleToolCall('compact_switch_status', { diagnose: true }, request(id), ui).then(r => r.content[0].text);
  return { homeDir, env, installed, runtime, createRuntime, start, startAppAutoCompactWorker, hostFile, config, disable,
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
  assert.match(read(path.join(f.installed.registrationRoot, 'hooks.json'))['compact-switch-guard'].Stop[0].command, /--event Stop$/);
  assert.equal(read(f.config).sidecars['compact-switch/app-auto-compact'].enabled, true);
  for (const item of ['.local', '.codex']) assert.equal(fs.existsSync(path.join(f.homeDir, item)), false);
  assert.deepEqual(fs.readdirSync(path.join(f.homeDir, '.agents')).sort(), ['compact-switch', 'compact-switch-install-backups']);
  const journal = read(path.join(f.installed.backupPath, 'install.json'));
  assert.ok(journal.entries.some(entry => entry.file === f.installed.manifestPath && entry.before === null));
  assert.equal(f.startAppAutoCompactWorker({ env: f.env }).reason, 'missing_host_environment');
  assert.equal(fs.existsSync(f.hostFile), false);
  const initialStatus = await f.status(owned);
  assert.match(initialStatus, /unconfirmed/);
  assert.equal((await f.runtime.handleToolCall('compact_switch_compact', { keep, conversationId: owned }, undefined, ui))
    .content[0].text, `${unavailable}（缺少 App 原生会话 ID）`);
  assert.equal(f.job(), undefined);
  const html = fs.readFileSync(path.join(f.installed.targetRoot, 'ui', 'compact-card.html'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]));
  const card = html.slice(html.indexOf('card.ontoolresult ='), html.indexOf('card.ontoolcancelled ='));
  assert.match(card, /app_auto_compact/);
  assert.match(html, /pollAppJob/);
  assert.match(html, /manual_compact_copy/);
});

test('native hook accepts real App variants and resolves explicit endpoints amid duplicate session IDs', async t => {
  const f = await fixture(t);
  f.user(owned, 'first user request');
  f.checkpoint(owned);
  const canonical = core.readAppCompactTranscript({ conversationId: owned, env: f.env }).path;
  const artifact = path.resolve(path.dirname(canonical), '..', '..');
  const cliArtifact = path.join(f.homeDir, '.gemini', 'antigravity-cli', 'brain', owned);
  const cliPath = path.join(cliArtifact, '.system_generated', 'logs', 'transcript.jsonl');
  const full = path.join(path.dirname(canonical), 'transcript_full.jsonl');
  const realPayload = { hookEventName: 'PreInvocation', conversationId: owned, session_id: '',
    transcript_path: '', transcriptPath: null, artifactDirectoryPath: artifact };
  const resolve = payload => core.resolveNativeHookTranscript(payload, owned, f.env);
  assert.equal(resolve({ conversation_id: owned }).endpoint, 'antigravity');
  assert.equal(resolve(realPayload).transcript.path, canonical);
  fs.writeFileSync(full, 'invalid full alias contents');
  assert.equal(resolve({ transcriptPath: full }).transcript.path, canonical);
  fs.mkdirSync(path.dirname(cliPath), { recursive: true });
  fs.writeFileSync(cliPath, fs.readFileSync(canonical, 'utf8').replace('first user request', 'CLI goal'));
  const stateFile = core.sessionFilePath(owned, f.env);
  const readFile = fs.readFileSync;
  const reads = t.mock.method(fs, 'readFileSync', (...args) => readFile(...args));
  const blocked = [
    { conversationId: owned, artifactDirectoryPath: '', transcript_path: null },
    { artifactDirectoryPath: artifact, artifact_directory_path: cliArtifact },
    { artifactDirectoryPath: artifact, transcriptPath: cliPath },
  ];
  for (const payload of blocked) {
    assert.equal(resolve(payload), undefined);
    assert.deepEqual(core.evaluateHookPayload({ hookEventName: 'PreInvocation', ...payload }, f.env), {});
    assert.equal(fs.existsSync(stateFile), false);
  }
  assert.ok(!reads.mock.calls.some(call => [canonical, cliPath].includes(call.arguments[0])));
  reads.mock.restore();

  fs.unlinkSync(full);
  assert.throws(() => fs.lstatSync(full), { code: 'ENOENT' });
  assert.equal(resolve(realPayload).endpoint, 'antigravity');
  assert.equal(resolve({ transcript_path: full }).endpoint, 'antigravity');
  assert.equal(resolve({ transcriptPath: cliPath, artifact_directory_path: cliArtifact }).endpoint, 'antigravity-cli');
  core.evaluateHookPayload({ hookEventName: 'PreInvocation', session_id: '', transcript_path: full }, f.env);
  assert.equal(core.loadSessionState(owned, f.env).autoGoal, undefined);
  assert.equal(core.loadSessionState(owned, f.env).confirmedCompactionCount, 1);
  const legacy = path.join(f.homeDir, 'legacy.jsonl');
  fs.writeFileSync(legacy, JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'legacy goal' }) + '\n');
  core.evaluateHookPayload({ hookEventName: 'PreInvocation', conversationId: 'legacy',
    transcriptPath: path.relative(process.cwd(), legacy) }, f.env);
  assert.equal(core.loadSessionState('legacy', f.env).initPrompted, true);
  for (const conflict of [
    { ...realPayload, session_id: 'another-session' },
    { ...realPayload, transcript_path: cliPath },
    { transcript_path: full, transcriptPath: canonical },
    { ...realPayload, artifact_directory_path: cliArtifact },
    { transcriptPath: path.join(f.homeDir, 'unrelated.jsonl') },
    { artifactDirectoryPath: path.join(f.homeDir, 'unrelated') },
  ]) assert.equal(resolve(conflict), undefined, JSON.stringify(conflict));
  fs.writeFileSync(cliPath, 'incomplete');
  assert.equal(resolve({ conversationId: owned }), undefined);
  assert.equal(resolve({ transcriptPath: cliPath }), undefined);
  assert.equal(resolve(realPayload).endpoint, 'antigravity');

  fs.unlinkSync(cliPath);
  fs.unlinkSync(stateFile);
  const originalTranscript = fs.readFileSync(canonical, 'utf8');
  const preInvocation = payload => core.evaluateHookPayload({ hookEventName: 'PreInvocation', conversationId: owned,
    ...payload }, f.env);
  const idePath = cliPath.replace('antigravity-cli', 'antigravity-ide');
  fs.mkdirSync(path.dirname(idePath), { recursive: true });
  fs.copyFileSync(legacy, idePath);
  const assertRejected = (payload, expectedCanonicalReads) => {
    const reads = t.mock.method(fs, 'readFileSync', (...args) => readFile(...args));
    try {
      assert.deepEqual(preInvocation(payload), {});
      const paths = reads.mock.calls.map(call => call.arguments[0]);
      assert.equal(paths.filter(file => file === canonical).length, expectedCanonicalReads);
      assert.ok(!paths.includes(idePath));
      assert.ok(!paths.includes(stateFile));
      assert.equal(fs.existsSync(stateFile), false);
    } finally {
      reads.mock.restore();
    }
  };
  for (const foreignRow of [{ conversation_id: 'other-session' }, { conversation_id: owned, conversationId: 'other-session' }]) {
    fs.writeFileSync(canonical, originalTranscript + JSON.stringify({ ...foreignRow, step_index: 2,
      type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'foreign goal' }) + '\n');
    for (const payload of [{}, { transcriptPath: canonical }]) assertRejected(payload, 1);
  }
  fs.copyFileSync(legacy, canonical);
  preInvocation({ transcriptPath: canonical });
  assert.equal(core.loadSessionState(owned, f.env).initPrompted, true);
  fs.unlinkSync(stateFile);

  const external = path.join(f.homeDir, 'redirected-artifact');
  fs.renameSync(artifact, external);
  fs.symlinkSync(external, artifact, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(resolve(realPayload), undefined);
  assert.equal(resolve({ transcriptPath: canonical }), undefined);
  assert.equal(core.readAppCompactTranscript({ conversationId: owned, env: f.env }).complete, false);
  assertRejected({}, 0);
  fs.unlinkSync(path.join(external, path.relative(artifact, canonical)));
  assertRejected({}, 0);
});

function acceptedUnsentAppTicket(f, owner = core.createAppCompactOwner()) {
  const job = issueWithoutReceipt(f);
  const key = { conversationId: owned, ticket: job.ticket, env: f.env };
  assert.equal(core.claimAppCompactJob({ ...key, owner }).status, 'ok');
  core.updateAppCompactJob({ ...key, owner, update: () => ({
    phase: 'compact', acceptedAtMs: Date.now(), acceptedInstanceId: owner.instanceId,
  }) });
  assert.equal(core.settleAppCompactReceipt(key).status, 'ok');
  return { job, key, owner };
}

const pollAppCard = (f, ticket, conversationId = owned) => f.runtime.handleToolCall('compact_switch_consume_ticket',
  { action: 'poll_app_job', conversationId, ticket }, request(owned), ui).then(reply => reply.structuredContent);
const withReason = (reasonCode, terminal = false, landed = false) => {
  const reasonText = core.appCompactReasonText(reasonCode, terminal, landed);
  return { reasonCode, reasonText, reason: reasonText };
};
const waitingReason = code => ({ status: 'waiting', terminal: false, ...withReason(code) });
const appCardWaiting = { status: 'waiting', terminal: false };

test('App card waits for contiguous evidence from the send watermark through the checkpoint', async t => {
  for (const evidence of ['send watermark', 'attempt without watermark', 'recorded checkpoint only']) {
    for (const gap of ['before input', 'after input']) await t.test(`${evidence}, gap ${gap}`, async t => {
      const f = await fixture(t);
      f.seed(owned);
      const { job, key, owner } = acceptedUnsentAppTicket(f);
      const addModel = index => f.add(owned, { step_index: index, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE' });
      const watermark = evidence === 'send watermark' ? job.armedAtStepIndex + 2 : job.armedAtStepIndex;
      if (evidence === 'send watermark') addModel(watermark);
      const inputIndex = watermark + (gap === 'before input' ? 2 : 1);
      const checkpoint = watermark + 3;
      const update = patch => assert.equal(core.updateAppCompactJob({ ...key, owner, update: () => patch }).status, 'ok');
      if (evidence === 'recorded checkpoint only') {
        update({ checkpointStepIndex: checkpoint });
      } else {
        update({ compactAttempt: { count: 1, outcome: 'submitted',
          ...(evidence === 'send watermark' && { watermark }) } });
      }
      f.add(owned, { step_index: checkpoint, type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE', turn_id: 'compact-turn' });
      assert.deepEqual(await pollAppCard(f, job.ticket), appCardWaiting);
      f.add(owned, { step_index: inputIndex, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE',
        content: '/compact', turn_id: 'compact-turn' });
      assert.deepEqual(await pollAppCard(f, job.ticket), appCardWaiting);
      update({ checkpointStepIndex: checkpoint });
      assert.deepEqual(await pollAppCard(f, job.ticket), appCardWaiting);
      addModel(gap === 'before input' ? watermark + 1 : inputIndex + 1);
      addModel(checkpoint + 2);
      assert.deepEqual(await pollAppCard(f, job.ticket), { status: 'confirmed', terminal: false, outcome: 'checkpoint' });
      update({ checkpointStepIndex: checkpoint + 1 });
      assert.deepEqual(await pollAppCard(f, job.ticket), appCardWaiting);
    });
  }
});

test('manual and App hard-water requests both replace an unsent previous-turn ticket', async t => {
  const cases = ['pending', 'waiting', 'compact'].flatMap(phase => [false, true].map(automatic => ({ phase, automatic })));
  for (const { phase, automatic } of cases) await t.test(`${automatic ? 'automatic' : 'manual'} from ${phase}`, async t => {
    const f = await fixture(t);
    const h = await fixtureHost(f);
    h.source.state.runState = running;
    f.seed(owned);
    const worker = f.start({ timing: { ...timing, phaseDeadlineMs: 8000, anomalyBudgetMs: 6000 } });
    let prior;
    if (phase === 'waiting') {
      assert.equal((await f.compact(owned)).content[0].text, queued);
      prior = await until(() => f.job()?.phase === 'waiting' && f.job());
    } else {
      prior = phase === 'pending' ? issueWithoutReceipt(f) : acceptedUnsentAppTicket(f).job;
    }
    assert.deepEqual(await pollAppCard(f, prior.ticket), phase === 'waiting' && f.job().reason ? waitingReason(f.job().reason) : appCardWaiting);
    f.user(owned, 'new turn');
    f.checkpoint(owned);
    assert.deepEqual(await pollAppCard(f, prior.ticket), f.job().reason ? waitingReason(f.job().reason) : appCardWaiting);
    core.evaluateHookPayload({ hookEventName: 'PreInvocation', conversation_id: owned }, f.env);
    const validInput = f.add(owned, { source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'new work', turn_id: 'new-turn' });
    f.add(owned, { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 312000,
      turn_id: 'new-turn', tool_calls: [{ name: 'work' }] });
    f.user(owned, 'refused replay', 'REJECTED');
    f.user(owned, 'cancelled replay', 'CANCELLED');
    assert.equal(f.job().phase, phase);
    if (automatic) {
      let candidate;
      core.evaluateHookPayload({ hookEventName: 'PreInvocation', conversation_id: owned, session_id: '' }, f.env, Date.now(),
        { onHardWater: value => { candidate = value; } });
      assert.equal(candidate.endpoint, 'antigravity');
      assert.equal(await f.runtime.requestAutomaticAppCompact(candidate), true);
    } else {
      const wire = { ...request(owned), method: 'tools/call' };
      const reply = await f.runtime.handleToolCall('compact_switch_compact', { keep }, wire, ui);
      assert.deepEqual(reply, { content: [{ type: 'text', text: queued }],
        _meta: { 'compact-switch/card-result': { cardAction: 'app_auto_compact', appStatus: 'queued',
          conversationId: owned, ticket: f.job().ticket } } });
    }
    const latest = f.job();
    assert.notEqual(latest.ticket, prior.ticket);
    assert.equal(latest.sourceInputStepIndex, validInput);
    assert.equal(read(journalFile(f, prior)).reason, 'user_intervened');
    assert.deepEqual(await pollAppCard(f, latest.ticket), f.job().reason ? waitingReason(f.job().reason) : appCardWaiting);
    const key = { conversationId: owned, ticket: latest.ticket, env: f.env, owner: worker.owner };
    assert.equal(core.updateAppCompactJob({ ...key, update: () => ({
      compactAttempt: { count: 1, watermark: latest.armedAtStepIndex, outcome: 'submitted' },
    }) }).status, 'ok');
    f.user(owned, '/compact');
    f.add(owned, { source: 'MODEL', type: 'CHECKPOINT', status: 'DONE' });
    f.add(owned, { source: 'SYSTEM', type: 'CHECKPOINT', status: 'RUNNING' });
    assert.deepEqual(await pollAppCard(f, latest.ticket), f.job().reason ? waitingReason(f.job().reason) : appCardWaiting);
    const checkpointStepIndex = f.checkpoint(owned);
    assert.deepEqual(await pollAppCard(f, latest.ticket), { status: 'confirmed', terminal: false, outcome: 'checkpoint' });
    assert.deepEqual(await pollAppCard(f, prior.ticket),
      { status: 'not_applied', terminal: true, ...withReason('user_intervened', true) });
    assert.deepEqual(await pollAppCard(f, latest.ticket, 'other'), { status: 'not_applied', terminal: true, ...withReason('ticket_unknown', true) });
    await assert.rejects(f.runtime.handleToolCall('compact_switch_consume_ticket',
      { action: 'poll_app_job', conversationId: owned, ticket: latest.ticket }, request(owned)), /Unknown tool/);
    assert.equal(core.updateAppCompactJob({ ...key, update: () => ({
      checkpointStepIndex, phase: 'failed', reason: 'user_intervened', finishedAtMs: Date.now(),
    }) }).status, 'ok');
    assert.deepEqual(await pollAppCard(f, latest.ticket),
      { status: 'not_applied', terminal: true, ...withReason('user_intervened', true, true), landed: true });
  });
});

test('App ticket takeover preserves journals with a send or handover already in progress', async t => {
  for (const fields of [
    { compactAttempt: { count: 1, watermark: 1, outcome: 'submitted' } },
    { resumeAttempt: { count: 1 } },
    { sourceWakeAttempt: { count: 1 } },
    { createIntent: { stage: 'ready' } },
    { targetAttempt: { count: 1 } },
    { executionConversationId: 'target-in-progress' },
    { deliveryIssued: { resume: 1 } },
  ]) await t.test(Object.keys(fields)[0], async t => {
    const f = await fixture(t);
    const host = await fixtureHost(f);
    host.source.state.runState = running;
    f.seed(owned);
    const owner = core.createAppCompactOwner();
    const { job } = acceptedUnsentAppTicket(f, owner);
    core.writeJsonAtomically(f.hostFile, { version: 1, basis: 'host_handshake', support: 'observed',
      pluginVersion: core.PLUGIN_VERSION, runtimeDigest: appRuntimeDigest(f.installed.targetRoot),
      observedAt: new Date().toISOString(), ...owner });
    const file = journalFile(f, job);
    core.writeJsonAtomically(file, { ...read(file), ...fields });
    f.add(owned, { source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'new work', turn_id: 'new-turn' });
    f.add(owned, { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: 312000,
      turn_id: 'new-turn', tool_calls: [{ name: 'work' }] });
    let candidate;
    core.evaluateHookPayload({ hookEventName: 'PreInvocation', conversation_id: owned }, f.env, Date.now(),
      { onHardWater: value => { candidate = value; } });
    assert.ok(candidate);
    assert.equal(await f.runtime.requestAutomaticAppCompact(candidate), false);
    const reply = await f.compact(owned);
    assert.equal(reply._meta?.['compact-switch/card-result']?.ticket, job.ticket);
    assert.equal(f.job().ticket, job.ticket);
    assert.equal(f.job().finishedAtMs, undefined);
    for (const [key, value] of Object.entries(fields)) assert.deepEqual(f.job()[key], value);
  });
});

test('App card requires checkpoint attribution to a sent compact attempt', async t => {
  for (const scenario of ['foreign turn', 'missing step', 'rejected send', 'unsent attempt']) {
    await t.test(scenario, async t => {
      const f = await fixture(t);
      f.seed(owned);
      const { job, key, owner } = acceptedUnsentAppTicket(f);
      const outcome = scenario === 'rejected send' ? 'rejected' : scenario === 'unsent attempt' ? 'not_sent' : 'submitted';
      const update = patch => core.updateAppCompactJob({ ...key, owner, update: () => patch });
      update({ compactAttempt: { count: 1, watermark: job.armedAtStepIndex, outcome } });
      const input = f.add(owned, { type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: '/compact', turn_id: 'compact-turn' });
      const gap = scenario === 'missing step';
      const turn = scenario === 'foreign turn' ? 'other-turn' : scenario === 'missing step' ? undefined : 'compact-turn';
      const checkpoint = input + (gap ? 2 : 1);
      f.add(owned, { step_index: checkpoint, type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE', turn_id: turn });
      assert.deepEqual(await pollAppCard(f, job.ticket), appCardWaiting);
      update({ checkpointStepIndex: checkpoint });
      assert.deepEqual(await pollAppCard(f, job.ticket), appCardWaiting);
      if (gap) {
        f.add(owned, { step_index: input + 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'new user input' });
        assert.deepEqual(await pollAppCard(f, job.ticket), appCardWaiting);
      }
    });
  }
});

test('an accepted App miss is reported once across PreInvocation and status and cleared by a newer checkpoint', async t => {
  for (const first of ['hook', 'status', 'checkpoint']) await t.test(first, async t => {
    const f = await fixture(t);
    f.seed(owned);
    f.checkpoint(owned);
    const { key, owner } = acceptedUnsentAppTicket(f);
    const { job } = core.updateAppCompactJob({ ...key, owner, update: () => ({
      phase: 'failed', reason: 'phase_deadline', finishedAtMs: Date.now(),
    }) });
    assert.equal(job.phase, 'failed');
    f.user(owned, 'next user request');
    const hook = () => core.evaluateHookPayload({ hookEventName: 'PreInvocation', conversation_id: owned, session_id: '' }, f.env)
      .injectSteps?.[0]?.systemMessage.systemMessage ?? '';
    const status = () => f.runtime.handleToolCall('compact_switch_status', {}, request(owned), ui).then(r => r.content[0].text);
    const notice = '上次压缩未生效（未落盘 CHECKPOINT，原因：当前阶段已到时限）；如需压缩请重新自调 compact_switch_compact。';
    if (first === 'checkpoint') {
      f.checkpoint(owned);
    } else {
      const text = first === 'hook' ? hook() : await status();
      assert.ok(text.includes(notice));
      assert.doesNotMatch(text, /[0-9a-f]{32}/);
    }
    assert.ok(!hook().includes(notice));
    assert.ok(!(await status()).includes(notice));
  });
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
  assert.equal(before.env.COMPACT_SWITCH_SIDECAR_REV, `1.6.1-${appRuntimeDigest(f.installed.targetRoot)}`);
  const denied = 'native-denied';
  f.seed(owned);
  f.seed(denied);
  const cold = [f.compact(owned), f.compact(denied)];
  assert.equal(f.job(), undefined);
  assert.equal(f.job(denied), undefined);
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
  assert.equal(b.content[0].text, `${unavailable}（宿主拒绝授权）`);
  assert.equal(b.structuredContent.reason, 'permission_denied');
  assert.deepEqual({ ...change, env: before.env }, before);
  assert.deepEqual(read(f.installed.manifestPath), change);
  assert.equal(f.job().acceptedInstanceId, worker.owner.instanceId);
  const coldTicket = f.job().ticket;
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
  assert.equal(cold.content[0].text, `${unavailable}（执行器未回执）`);
  assert.equal(cold.structuredContent.reason, 'executor_not_ready');
  assert.notEqual(read(f.installed.manifestPath).env.COMPACT_SWITCH_SIDECAR_REV, before.env.COMPACT_SWITCH_SIDECAR_REV);
  assert.equal(f.job(), undefined);
  assert.match(await f.status(owned), /observed/);
  f.model(owned);
  let reads = 0;
  let writes = 0;
  const worker = f.start({
    getConversation: async () => { reads++; return { id: owned, state: { runState: idle } }; },
    sendCompact: async () => { writes++; return { status: 'ok' }; },
  });
  await sleep(90);
  assert.deepEqual([reads, writes], [0, 0]);
  assert.equal(f.job(), undefined);
  assert.equal((await f.compact(owned)).content[0].text, queued);
  assert.equal(f.job().acceptedInstanceId, worker.owner.instanceId);
});

test('a reused live PID cannot acknowledge a receipt before the new worker takes ownership', async t => {
  const f = await fixture(t, { coldMs: 10000 });
  f.seed(owned);
  const unrelated = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
    cwd: f.homeDir, env: { ...process.env, ...f.env }, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true,
  });
  const exited = once(unrelated, 'exit');
  f.closers.push(async () => { unrelated.stdin.end(); await exited; });
  const announced = {
    version: 1, support: 'observed', basis: 'host_handshake', observedAt: new Date().toISOString(),
    ...core.createAppCompactOwner(), pluginVersion: core.PLUGIN_VERSION, runtimeDigest: appRuntimeDigest(f.installed.targetRoot),
  };
  fs.mkdirSync(path.dirname(f.hostFile), { recursive: true });
  core.writeJsonAtomically(f.hostFile, announced);
  const attempt = f.compact(owned);
  const job = f.job();
  const owner = { ...core.createAppCompactOwner(), pid: unrelated.pid };
  assert.equal(core.appCompactOwnerIsCurrent(owner), false);
  core.writeJsonAtomically(f.hostFile, { ...announced, ...owner });
  const file = path.join(core.appCompactDirectory(f.env), `${owned}.${job.ticket}.json`);
  core.writeJsonAtomically(file, {
    ...job, owner, claimedAtMs: job.createdAtMs, acceptedAtMs: job.createdAtMs, acceptedInstanceId: owner.instanceId,
  });
  const worker = f.start({
    timing: { ...timing, pickupDeadlineMs: 6500, receiptDeadlineMs: 10000 },
    getConversation: async () => ({ id: owned, state: { runState: running } }),
  });
  await until(() => f.job().acceptedInstanceId === worker.owner.instanceId, 8000);
  assert.equal((await attempt).content[0].text, queued);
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
  const workerTiming = { ...timing, anomalyBudgetMs: 8000 };
  const previousWorker = f.start({ getConversation: run(owned), sendCompact, sendResume, timing: workerTiming });
  const activeWorker = f.start({ getConversation: args => run(args.conversationId)(args), sendCompact, sendResume, timing: workerTiming });
  assert.notEqual(previousWorker.owner.instanceId, activeWorker.owner.instanceId);
  f.env.ANTIGRAVITY_CONVERSATION_ID = other;
  const results = await Promise.all([
    f.runtime.handleToolCall('compact_switch_compact', { keep, continuePrompt, goal, conversationId: other }, request(owned), ui),
    f.compact(other, { keep: '隔离另一个窗口' }),
  ]);
  assert.deepEqual(results.map(r => r.content[0].text), [queued, queued]);
  assert.equal(f.job().owner.instanceId, activeWorker.owner.instanceId);
  assert.equal(f.job(other).owner.instanceId, activeWorker.owner.instanceId);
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

const waitTask = `${owned}/task-785`;

function startBackgroundTask(f, name, daemon = false) {
  f.add(owned, { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
    { id: 'wait', name, arguments: JSON.stringify({ CommandLine: 'example-task', IsDaemon: daemon }) },
  ] });
  f.add(owned, { source: 'SYSTEM', type: 'TOOL_RESULT', status: 'DONE', tool_call_id: 'wait',
    content: `Tool is running as a background task with task id: ${waitTask}` });
}

async function resumeHost(f, afterCheckpoint = () => {}, workerTiming = timing, beforeResumePlanner = () => {}) {
  const h = await fixtureHost(f);
  const sends = [];
  h.handlers.SendUserCascadeMessage = ({ cascadeId, items }, response) => {
    assert.equal(cascadeId, owned);
    if (items[0].text) {
      sends.push(items);
      f.user(owned, items[0].text);
      beforeResumePlanner();
      f.model(owned);
    } else {
      f.user(owned, '/compact');
      f.checkpoint(owned);
      afterCheckpoint(h.source);
    }
    h.reply(response, 200, {});
  };
  const worker = f.start({ timing: workerTiming });
  return { ...h, sends, worker };
}

async function assertResumedOnce(f, sends, timeout) {
  await until(() => f.job().finishedAtMs !== undefined, timeout);
  assert.equal(f.job().phase, 'completed');
  assert.equal(f.job().reason, 'resumed_in_place');
  assert.equal(f.job().resumeAttempt.count, 1);
  assert.deepEqual(sends, [[{ text: '继续' }]]);
}

test('an idle source resumes once after CHECKPOINT regardless of background work', async t => {
  for (const condition of ['run_command', 'schedule', 'IsDaemon=true', 'historical task log', 'running subagent',
    'SYSTEM_MESSAGE', 'SYSTEM USER_INPUT', 'SYSTEM_SDK USER_INPUT']) {
    await t.test(condition, async t => {
      const f = await fixture(t);
      f.seed(owned);
      const childId = 'native-child';
      const workerTiming = { ...timing, phaseDeadlineMs: 8000, anomalyBudgetMs: 5000, pickupDeadlineMs: 6000 };
      const h = await resumeHost(f, () => {
        if (condition === 'SYSTEM_MESSAGE') {
          f.add(owned, { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'Background reply' });
          f.model(owned);
        } else if (condition.endsWith('USER_INPUT')) {
          f.add(owned, { source: condition.split(' ')[0], type: 'USER_INPUT', status: 'DONE', content: 'Post-checkpoint hook' });
          f.model(owned);
        }
      }, workerTiming);
      if (condition === 'historical task log') {
        const tasks = path.join(f.homeDir, '.gemini', 'antigravity', 'brain', owned, '.system_generated', 'tasks');
        fs.mkdirSync(tasks, { recursive: true });
        fs.writeFileSync(path.join(tasks, 'task-785.log'), 'running');
      } else if (condition === 'running subagent') {
        const subagents = path.join(f.homeDir, '.gemini', 'antigravity', 'brain', owned, '.system_generated', 'subagents');
        fs.mkdirSync(subagents, { recursive: true });
        fs.writeFileSync(path.join(subagents, 'child.json'), JSON.stringify({
          state: 'SUBAGENT_STATE_ALIVE', conversationId: childId,
        }));
        const child = fixtureConversation(childId);
        child.state.runState = running;
        h.conversations.set(childId, child);
      } else if (!condition.startsWith('SYSTEM')) {
        startBackgroundTask(f, condition === 'schedule' ? 'schedule' : 'run_command', condition === 'IsDaemon=true');
      }
      assert.equal((await f.compact(owned)).content[0].text, queued);
      f.model(owned);
      await assertResumedOnce(f, h.sends, 9000);
      assert.equal(h.calls.some(call => call.body.conversationId === childId), false);
    });
  }
});

test('a native reply runs to idle and restores the resident content before the plain resume', async t => {
  const f = await fixture(t);
  const board = path.join(f.homeDir, 'board.md');
  const role = 'builder';
  const roleText = '示例角色原文';
  const boardText = '# 当前执行看板\n等待下属回包';
  Object.assign(f.env, { COMPACT_SWITCH_SKILL_DIR: f.homeDir, COMPACT_SWITCH_ROLE_PATTERN: '{role}.md' });
  fs.writeFileSync(path.join(f.homeDir, `${role}.md`), roleText);
  fs.writeFileSync(board, `${boardText}\n# 历史事项`);
  f.seed(owned);
  startBackgroundTask(f, 'run_command');
  const reply = `sender=${waitTask}\n下属已回包`;
  const h = await resumeHost(f, source => {
    source.state.runState = running;
    f.add(owned, { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: reply });
    f.add(owned, { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING' });
  });
  assert.equal((await f.compact(owned, { role, board })).content[0].text, queued);
  f.model(owned);
  await until(() => f.job().reason === 'waiting_for_idle');
  assert.equal(h.sends.length, 0);

  const { path: transcriptPath, lastCompactStepIndex } = core.readAppCompactTranscript({ conversationId: owned, env: f.env });
  const payload = { hookEventName: 'PreInvocation', conversationId: owned, transcriptPath,
    systemMessage: { systemMessage: reply } };
  const hook = core.evaluateHookPayload(payload, f.env);
  assert.equal(hook.injectSteps.length, 1);
  const message = hook.injectSteps[0].systemMessage.systemMessage;
  for (const value of [goal, keep]) assert.equal(message.split(value).length - 1, 1);
  assert.ok(message.includes('角色卡:') && message.includes('进度看板:'));
  assert.ok(!message.includes(roleText) && !message.includes(boardText));
  assert.equal(core.loadSessionState(owned, f.env).lastInjectedCompactStep, lastCompactStepIndex);
  assert.deepEqual(core.evaluateHookPayload(payload, f.env), {});

  h.source.state.runState = idle;
  f.add(owned, { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'Hook during planner' });
  const native = () => core.readAppCompactTranscript({ conversationId: owned, env: f.env });
  assert.equal(core.appCompactNativeActive(native()), true);
  await sleep(timing.pollMs * 3);
  assert.equal(h.sends.length, 0);
  f.model(owned);
  await until(() => f.job().phase === 'completed');
  assert.equal(f.job().reason, 'resumed_naturally');
  assert.deepEqual(h.sends, []);
});

test('host restart settles leftover planner and compaction steps before resuming', async t => {
  const f = await fixture(t);
  f.seed(owned);
  const h = await resumeHost(f, () => {
    f.add(owned, { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING', turn_id: 'abandoned' });
    f.add(owned, { source: 'SYSTEM', type: 'COMPACTION', status: 'RUNNING' });
  });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.model(owned);
  await until(() => f.job().reason === 'waiting_for_idle');
  const native = () => core.readAppCompactTranscript({ conversationId: owned, env: f.env });
  assert.equal(native().compactionRunning, true);
  assert.equal(h.sends.length, 0);
  f.add(owned, { source: 'SYSTEM_SDK', type: 'USER_INPUT', status: 'DONE',
    content: 'All your background tasks have been stopped due to server restart' });
  assert.equal(native().compactionRunning, false);
  assert.equal(core.appCompactNativeActive(native()), false);
  await assertResumedOnce(f, h.sends);
});

test('rejected or cancelled input rows do not cancel a ticket or split a turn', async t => {
  const f = await fixture(t);
  f.seed(owned);
  const rejectedInputs = () => {
    for (const status of ['REJECTED', 'CANCELLED', 'CANCELED']) f.user(owned, 'Ignored input', status);
  };
  const h = await resumeHost(f, rejectedInputs, timing, rejectedInputs);
  assert.equal((await f.compact(owned)).content[0].text, queued);
  rejectedInputs();
  f.model(owned);
  await assertResumedOnce(f, h.sends);
});

test('a real user input or a turn cancellation after CHECKPOINT stops the resume', async t => {
  for (const explicit of [true, false]) {
    await t.test(explicit ? 'explicit user input' : 'native turn cancellation', async t => {
      const f = await fixture(t);
      f.seed(owned);
      const h = await resumeHost(f, () => {
        if (explicit) f.user(owned, '暂停当前任务');
        else f.add(owned, { source: 'SYSTEM', type: 'TURN_ABORTED', status: 'DONE' });
      });
      assert.equal((await f.compact(owned)).content[0].text, queued);
      f.model(owned);
      await until(() => f.job().finishedAtMs !== undefined);
      assert.equal(f.job().phase, 'cancelled');
      assert.equal(f.job().reason, explicit ? 'user_intervened' : 'turn_aborted');
      assert.deepEqual(h.sends, []);
    });
  }
});

test('periodic pointer scan picks up tickets without fs.watch events', async t => {
  const f = await fixture(t);
  f.seed(owned);
  const { sends, worker } = await resumeHost(f, undefined, { ...timing, scanMs: 20 });
  worker.watcher.removeAllListeners('change');
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.model(owned);
  await assertResumedOnce(f, sends);
});

test('two rejected compact attempts still reach the fallback with pending background work', async t => {
  const f = await fixture(t);
  f.seed(owned);
  startBackgroundTask(f, 'schedule');
  let attempts = 0;
  let handovers = 0;
  f.start({
    getConversation: async () => fixtureConversation(owned),
    sendCompact: async () => {
      attempts++;
      throw Object.assign(new Error('compact rejected'), { appDelivery: { outcome: 'rejected' } });
    },
    resumeInNewConversation: async () => { handovers++; return { status: 'exhausted', reason: 'target_exhausted' }; },
  });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.model(owned);
  await until(() => f.job().finishedAtMs !== undefined);
  assert.equal(f.job().phase, 'failed');
  assert.equal(f.job().reason, 'target_exhausted');
  assert.equal(f.job().checkpointStepIndex, undefined);
  assert.deepEqual([attempts, handovers], [2, 1]);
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

test('the installed HTTP adapter reconciles delayed compact and resume writes', { timeout: 55000 }, async t => {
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
    { name: 'compact socket timeout', kind: 'compact', fail: () => {} },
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
    await sleep(kind === 'compact' ? 700 : 100);
    assert.equal(posts[kind], 1);
    assert.equal(modelStarts, 0);
    if (kind === 'compact') {
      assert.ok(f.job().frozenAtMs);
      await f.runtime.handleToolCall('compact_switch_status', { keep: 'next session value' }, request(owned), ui);
      assert.equal(f.job().state.keep, keep);
    }
    lateDelivery();
    await until(() => f.job().phase === 'completed');
    assert.deepEqual(posts, { compact: 1, resume: 1 });
    assert.equal(modelStarts, 1);
  });
});

test('a manual compact after two unsent writes cancels fallback without claiming the checkpoint', async t => {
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
      throw Object.assign(new Error('connection refused'), { code: 'ECONNREFUSED' });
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
  f.user(owned, '/compact');
  f.checkpoint(owned);
  await sleep(100);
  assert.deepEqual(purposes, []);
  exhausted = true;
  await until(() => f.job().finishedAtMs !== undefined);
  assert.equal(f.job().phase, 'cancelled');
  assert.equal(f.job().reason, 'user_intervened');
  assert.deepEqual(purposes, []);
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
      timing: { ...timing, phaseDeadlineMs: 14000 },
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
    assert.equal(f.job().phase, cancelled ? 'cancelled' : 'completed', f.job().reason);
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
  const compactRequests = [];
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
        compactRequests.push(body);
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'resource_exhausted' }));
        return;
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
  assert.equal(compactRequests.length, 2);
  const sourceTrace = core.readAppCompactTranscript({ conversationId: owned, env: f.env });
  assert.equal(sourceTrace.explicitInputs.some(input => input.text === '/compact'), false);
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
  const receiptDeadlineMs = 250;
  let now = job.createdAtMs;
  let writes = 0;
  f.start({
    timing: { ...timing, receiptDeadlineMs, nowMs: () => now },
    getConversation: async () => ({ id: owned, state: { runState: idle } }),
    sendCompact: async () => { writes++; return { status: 'ok' }; },
  });
  await until(() => f.job().acceptedAtMs !== undefined);
  assert.equal(f.job().receiptConfirmedAtMs, undefined);
  now += receiptDeadlineMs;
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
  assert.equal(reply.content[0].text, `${unavailable}（接单回执超时，工作单已关闭）`);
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
  elapsed += 500;
  await until(() => f.job().phase === 'failed');
  assert.equal(f.job().sourceProgress.stage, 'waiting');
  assert.equal(f.job().reason, 'phase_deadline');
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
  assert.equal(blocked.content[0].text, `${unavailable}（此前的接续会话尚未确认结束）`);
  assert.equal(blocked.structuredContent.reason, 'prior_target_unresolved');
  assert.equal(blocked.structuredContent.targetId, targetId);
  assert.equal(f.job().ticket, oldTicket);
  assert.equal(checks, 1);
  targetSettled = true;
  assert.equal((await f.compact(owned, { keep: '新任务' })).content[0].text, queued);
  assert.notEqual(f.job().ticket, oldTicket);
  assert.equal(checks, 2);
});

test('a warm request reuses its process identity check and starts the receipt window after verification', async t => {
  let clockOffset = 0;
  let checks = 0;
  const nowMs = () => Date.now() + clockOffset;
  const f = await fixture(t, { nowMs, coldMs: 1800 });
  f.seed(owned);
  const worker = f.start({
    timing: { ...timing, nowMs },
    getConversation: async () => ({ id: owned, state: { runState: running } }),
  });
  const runtime = f.createRuntime({ ...core, appCompactOwnerIsCurrent(host, observedAt) {
    checks++;
    clockOffset = 2000;
    return core.appCompactOwnerIsCurrent(host, observedAt);
  } });
  assert.equal((await f.compact(owned, {}, runtime)).structuredContent.appStatus, 'queued');
  assert.equal(checks, 1);
  assert.equal(f.job().acceptedInstanceId, worker.owner.instanceId);
  assert.ok(f.job().receiptConfirmedAtMs);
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
  assert.equal(fresh.content[0].text, `${unavailable}（执行器未回执）`);
  assert.equal(fresh.structuredContent.reason, 'executor_not_ready');
  assert.equal(f.job().ticket, old.ticket);
  core.pollAppCompactJob({ conversationId: owned, ticket: old.ticket, env: f.env, nowMs: Date.now() + clockOffset });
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
  assert.equal(refused.content[0].text, `${unavailable}（插件或执行器已禁用）`);
  assert.equal(refused.structuredContent.reason, 'disabled');
  assert.equal(f.job(denied), undefined);
  assert.deepEqual(writes, []);

  fs.writeFileSync(f.config, enabled);
  f.model(denied);
  f.model(owned);
  h.source.state.runState = idle;
  await until(() => f.job().phase === 'completed');
  assert.equal(f.job().ticket, first.ticket);
  assert.equal(f.job(denied), undefined);
  assert.deepEqual(writes, [{ id: owned, kind: 'compact' }, { id: owned, kind: 'resume' }]);
});

function appHardWaterStep(f, id, turnId) {
  f.add(id, { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', input_tokens: 256000,
    turn_id: turnId, tool_calls: [{ name: 'work' }] });
}

function appPreInvocation(f, id, env = f.env) {
  const hooks = read(path.join(f.installed.registrationRoot, 'hooks.json'));
  const timeout = hooks['compact-switch-guard'].PreInvocation[0].timeout * 1000;
  return new Promise((resolve, reject) => {
    const isolated = { SystemRoot: process.env.SystemRoot, ...env, CLAUDE_CONFIG_DIR: f.homeDir,
      APPDATA: f.homeDir, LOCALAPPDATA: f.homeDir, TEMP: f.homeDir, TMP: f.homeDir };
    const child = execFile(process.execPath, [path.join(f.installed.targetRoot, 'hooks', 'hook-runner.mjs'),
      '--event', 'PreInvocation'], { env: isolated, cwd: f.homeDir, timeout, windowsHide: true },
    (error, output) => {
      if (error) return reject(error);
      try { resolve(JSON.parse(output).injectSteps?.[0]?.systemMessage.systemMessage); }
      catch (cause) { reject(new Error(`Invalid ${id} hook response (${output.length} bytes)`, { cause })); }
    });
    const artifactDirectoryPath = path.join(f.homeDir, '.gemini', 'antigravity', 'brain', id);
    child.stdin.end(JSON.stringify({ conversation_id: id, session_id: '', transcript_path: '', artifactDirectoryPath }));
  });
}

test('installed App PreInvocation retries a cold or exited Sidecar on the same turn without hook credentials', async t => {
  const f = await fixture(t);
  const h = await fixtureHost(f);
  const hookEnv = { HOME: f.homeDir, USERPROFILE: f.homeDir };
  for (const id of ['no-credentials', 'exited-sidecar']) {
    f.user(id, 'seed');
    appHardWaterStep(f, id);
    const conversation = fixtureConversation(id);
    conversation.state.runState = running;
    h.conversations.set(id, conversation);
  }
  const state = id => core.loadSessionState(id, f.env).lastAutomaticCompactTurn;
  const noTicket = async (id, env) => {
    assert.match(await appPreInvocation(f, id, env), /当前步骤收口后立即/);
    assert.equal(f.job(id), undefined);
    assert.equal(state(id), undefined);
  };
  await noTicket('no-credentials', hookEnv);
  const sidecar = await launchFixtureWorker(f);
  await noTicket('no-credentials', { ...hookEnv, ANTIGRAVITY_LS_ADDRESS: '192.0.2.1:12345' });
  assert.match(await appPreInvocation(f, 'no-credentials', hookEnv), /本轮结束自动压缩/);
  const first = f.job('no-credentials');
  assert.ok(first.receiptConfirmedAtMs);
  assert.equal(first.acceptedInstanceId, read(f.hostFile).instanceId);
  assert.equal(state('no-credentials'), 'antigravity:step:0');
  assert.equal(await appPreInvocation(f, 'no-credentials', hookEnv), undefined);
  assert.equal(f.job('no-credentials').ticket, first.ticket);

  const exitedHost = read(f.hostFile);
  await sidecar.stop();
  if (read(f.hostFile).instanceId !== exitedHost.instanceId) core.writeJsonAtomically(f.hostFile, exitedHost);
  await noTicket('exited-sidecar', hookEnv);
  await launchFixtureWorker(f);
  assert.match(await appPreInvocation(f, 'exited-sidecar', { ...hookEnv, ANTIGRAVITY_LS_ADDRESS: '  ' }), /本轮结束自动压缩/);
  assert.equal(f.job('exited-sidecar').acceptedInstanceId, read(f.hostFile).instanceId);
  assert.notEqual(f.job('exited-sidecar').acceptedInstanceId, exitedHost.instanceId);
  assert.ok(f.job('exited-sidecar').receiptConfirmedAtMs);
});

test('a Windows reader holding the released App route directory cannot discard an issued result',
  { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t);
  const dir = path.join(core.appCompactDirectory(f.env), '.coordination', 'issue-' + owned);
  const rmdir = fs.rmdirSync;
  let held = true;
  t.mock.method(fs, 'rmdirSync', (target, ...args) => {
    if (held && target === dir) {
      held = false;
      throw Object.assign(new Error('directory handle is still open'), { code: 'EPERM' });
    }
    return rmdir(target, ...args);
  });
  const issue = () => core.withSessionRoute(owned, f.env, 'antigravity', () => 'issued');
  assert.equal(issue(), 'issued');
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(issue(), 'issued');
  assert.equal(fs.existsSync(dir), false);
});

test('a Windows journal reader can finish before a receipt is published atomically',
  { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t);
  const file = path.join(f.homeDir, 'receipt.json');
  core.writeJsonAtomically(file, { phase: 'pending' });
  const rename = fs.renameSync;
  let attempts = 0;
  t.mock.method(fs, 'renameSync', (source, dest) => {
    if (dest === file && attempts++ === 0) {
      assert.equal(read(file).phase, 'pending');
      throw Object.assign(new Error('reader still holds destination'), { code: 'EPERM' });
    }
    return rename(source, dest);
  });
  core.writeJsonAtomically(file, { phase: 'cancelled' });
  assert.equal(attempts, 2);
  assert.equal(read(file).phase, 'cancelled');
});

test('installed App PreInvocation issues one ticket across concurrent hooks and a receipt timeout', async t => {
  const f = await fixture(t);
  const h = await fixtureHost(f);
  f.user(owned, 'seed');
  appHardWaterStep(f, owned);
  h.handlers.GetConversation = (_body, response) => h.reply(response, 404, {});
  const worker = f.start({ timing: { ...timing, receiptDeadlineMs: 8000, anomalyBudgetMs: 8000 } });
  assert.equal(worker.started, true);
  const replies = await Promise.all([appPreInvocation(f, owned), appPreInvocation(f, owned)]);
  assert.equal(replies.filter(reply => reply === undefined).length, 1);
  assert.match(replies.find(Boolean), /当前步骤收口后立即/);
  const job = f.job();
  assert.equal(job.phase, 'cancelled');
  assert.equal(job.reason, 'executor_not_ready');
  assert.equal(job.receiptConfirmedAtMs, undefined);
  assert.equal(core.loadSessionState(owned, f.env).lastAutomaticCompactTurn, 'antigravity:step:0');
  assert.equal(await appPreInvocation(f, owned), undefined);
  assert.equal(f.job().ticket, job.ticket);
  const journals = fs.readdirSync(core.appCompactDirectory(f.env)).filter(name => name.startsWith(`${owned}.`) &&
    /^[a-f0-9]{32}\.json$/.test(name.slice(owned.length + 1)));
  assert.deepEqual(journals, [path.basename(journalFile(f))]);
});

test('installed App PreInvocation rejects a receipt from a different Sidecar instance', async t => {
  const f = await fixture(t);
  const h = await fixtureHost(f);
  h.source.state.runState = running;
  f.user(owned, 'seed');
  appHardWaterStep(f, owned);
  const worker = f.start({ timing: { ...timing, receiptDeadlineMs: 8000, anomalyBudgetMs: 8000 } });
  assert.equal(worker.started, true);
  core.writeJsonAtomically(f.hostFile, { ...read(f.hostFile), instanceId: 'different-instance' });
  assert.match(await appPreInvocation(f, owned), /当前步骤收口后立即/);
  const job = f.job();
  assert.equal(job.acceptedInstanceId, undefined);
  assert.equal(job.phase, 'cancelled');
  assert.equal(job.receiptConfirmedAtMs, undefined);
  assert.equal(await appPreInvocation(f, owned), undefined);
  assert.equal(f.job().ticket, job.ticket);
  assert.equal(h.calls.filter(call => call.method === 'SendUserCascadeMessage').length, 0);
});

test('installed App PreInvocation admits a warm job, freezes recovery at send, and counts checkpoints itself', async t => {
  const f = await fixture(t);
  const h = await fixtureHost(f);
  const hook = id => appPreInvocation(f, id);
  f.start({ timing: { ...timing, pickupDeadlineMs: 8000, receiptDeadlineMs: 8000,
    phaseDeadlineMs: 12000, anomalyBudgetMs: 8000 } });

  for (let i = 1; i <= 2; i++) {
    f.user(owned, '/compact');
    f.checkpoint(owned);
    assert.doesNotMatch(await hook(owned) ?? '', /换窗提醒/);
  }
  assert.equal(h.calls.filter(call => call.method === 'SendUserCascadeMessage').length, 0);
  const earlierTime = Date.now() - 3000;
  f.add(owned, { source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
    content: 'earlier', turn_id: 'previous', created_at: earlierTime });
  f.add(owned, { source: 'SYSTEM', type: 'TOOL_RESULT', status: 'FAILED',
    turn_id: 'previous', created_at: earlierTime + 10 });
  f.add(owned, { source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'seed', turn_id: 'current' });
  appHardWaterStep(f, owned, 'current');
  h.source.state.runState = running;
  assert.match(await hook(owned), /本轮结束自动压缩/);
  const issued = f.job();
  assert.equal(issued.state.keep, '');
  assert.ok(issued.receiptConfirmedAtMs);
  const emptyHandover = core.buildAppHandoverPrompt({ job: { ...issued, handoverGoal: '目标正文',
    state: { ...issued.state, constraints: ['边界约束'] } } });
  assert.match(emptyHandover, /【目标】\n目标正文\n\n【用户硬约束与禁做项】\n边界约束/);
  assert.doesNotMatch(emptyHandover, /【补充】/);
  assert.equal(core.extractCleanUserRequest(emptyHandover), '目标正文');
  const updated = await f.compact(owned, { keep: 'latest before send', constraints: ['  原样约束  '] });
  assert.equal(updated.content[0].text, queued);
  assert.equal(f.job().ticket, issued.ticket);
  assert.equal(f.job().state.keep, 'latest before send');
  let compactWrites = 0;
  let heldResponse;
  h.handlers.SendUserCascadeMessage = ({ items }, response) => {
    if (!items[0].text) {
      compactWrites++;
      f.user(owned, '/compact');
      heldResponse = response;
      return;
    }
    f.user(owned, items[0].text);
    f.model(owned);
    h.reply(response, 200, {});
  };
  h.source.state.runState = idle;
  f.add(owned, { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', turn_id: 'previous' });
  await until(() => f.job().reason === 'waiting_for_final_response');
  assert.equal(compactWrites, 0);
  f.add(owned, { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: earlierTime + 20 });
  await sleep(timing.quietMs + 80);
  assert.equal(compactWrites, 0);
  f.add(owned, { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE' });
  await sleep(timing.quietMs + 80);
  assert.equal(compactWrites, 0);
  f.add(owned, { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', turn_id: 'current' });
  try { await until(() => heldResponse); } catch (error) {
    throw new Error(`Compact dispatch did not arrive (${f.job().phase}, ${f.job().reason}; ${h.calls.map(call => call.method)})`, { cause: error });
  }
  assert.ok(f.job().frozenAtMs);
  await f.runtime.handleToolCall('compact_switch_status', { keep: 'next recovery', constraints: [] }, request(owned), ui);
  assert.equal(core.loadSessionState(owned, f.env).confirmedCompactionCount, 2);
  h.reply(heldResponse, 200, {});
  await until(() => f.job().compactAttempt?.outcome === 'submitted');
  await sleep(timing.quietMs + 180);
  assert.equal(compactWrites, 1);
  f.checkpoint(owned);
  await until(() => ['resume', 'completed'].includes(f.job().phase));
  const recovery = await hook(owned);
  assert.match(recovery, /【用户硬约束与禁做项】\n  原样约束  /);
  assert.match(recovery, /latest before send/);
  assert.doesNotMatch(recovery, /换窗提醒|另开新会话/);
  assert.equal(core.loadSessionState(owned, f.env).confirmedCompactionCount, 3);
  assert.doesNotMatch(recovery, /next recovery|[0-9a-f]{32}/);
  assert.equal(await hook(owned), undefined);
  await until(() => f.job().phase === 'completed');
  assert.equal(compactWrites, 1);
  assert.equal(core.loadSessionState(owned, f.env).keep, 'next recovery');
  assert.deepEqual(core.loadSessionState(owned, f.env).constraints, []);
});

test('App final authorization refusal thaws an unsent compact attempt for the next status update', async t => {
  const f = await fixture(t);
  const h = await fixtureHost(f);
  const enabled = fs.readFileSync(f.config);
  const snapshots = [];
  let refused = false;
  f.seed(owned);
  h.source.state.runState = running;
  h.handlers.SendUserCascadeMessage = ({ items }, response) => {
    if (!items[0].text) {
      snapshots.push(f.job().state);
      f.user(owned, '/compact');
      f.checkpoint(owned);
    } else {
      f.user(owned, items[0].text);
      f.model(owned);
    }
    h.reply(response, 200, {});
  };
  f.start({ timing: { ...timing, phaseDeadlineMs: 8000, anomalyBudgetMs: 5000 }, sendCompact: async key => {
    if (!refused) { refused = true; f.disable(); }
    return core.sendAppCompact(key);
  } });
  assert.equal((await f.compact(owned, { keep: 'old keep', constraints: ['old rule'] })).content[0].text, queued);
  f.model(owned);
  h.source.state.runState = idle;
  await until(() => refused && f.job().compactAttempt === null);
  const originalTicket = f.job().ticket;
  assert.equal(snapshots.length, 0);
  assert.equal(f.job().frozenAtMs, undefined);
  await f.runtime.handleToolCall('compact_switch_status', { goal: 'new goal', keep: 'new keep',
    constraints: ['new rule'] }, request(owned), ui);
  fs.writeFileSync(f.config, enabled);
  await until(() => f.job().phase === 'completed');
  assert.equal(f.job().ticket, originalTicket);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].goal, 'new goal');
  assert.equal(snapshots[0].keep, 'new keep');
  assert.deepEqual(snapshots[0].constraints, ['new rule']);
});

for (const [status, code] of [[401, 'unauthenticated'], [403, 'permission_denied'], [429, 'resource_exhausted']]) {
  test(`App verified HTTP ${status} ${code} thaws and retries with the updated snapshot`, async t => {
    const f = await fixture(t);
    const h = await fixtureHost(f);
    const accepted = [];
    let posted = 0;
    f.seed(owned);
    h.source.state.runState = running;
    h.handlers.SendUserCascadeMessage = ({ items }, response) => {
      if (!items[0].text) {
        posted++;
        if (posted === 1) {
          h.source.state.runState = running;
          return h.reply(response, status, { code });
        }
        accepted.push(f.job().state);
        f.user(owned, '/compact');
        f.checkpoint(owned);
      } else {
        f.user(owned, items[0].text);
        f.model(owned);
      }
      h.reply(response, 200, {});
    };
    f.start({ timing: { ...timing, phaseDeadlineMs: 8000, anomalyBudgetMs: 5000 } });
    assert.equal((await f.compact(owned, { keep: 'prior keep', constraints: ['prior rule'] })).content[0].text, queued);
    f.model(owned);
    h.source.state.runState = idle;
    await until(() => posted === 1 && f.job().compactAttempt === null);
    const ticket = f.job().ticket;
    assert.deepEqual(accepted, []);
    assert.equal(f.job().frozenAtMs, undefined);
    await f.runtime.handleToolCall('compact_switch_status', { goal: 'updated goal', keep: 'updated keep',
      constraints: ['updated rule'] }, request(owned), ui);
    h.source.state.runState = idle;
    await until(() => f.job().phase === 'completed');
    assert.equal(f.job().ticket, ticket);
    assert.equal(posted, 2);
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].goal, 'updated goal');
    assert.equal(accepted[0].keep, 'updated keep');
    assert.deepEqual(accepted[0].constraints, ['updated rule']);
  });
}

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

test('write authorization rolls back an unsent resume and leaves its attempt number available', async t => {
  for (const mode of ['first attempt', 'retry', 'phase deadline']) {
    await t.test(mode, async t => {
      const priorCount = mode === 'retry' ? 1 : 0;
      const f = await fixture(t);
      f.seed(owned);
      const h = await fixtureHost(f);
      const sends = [];
      const attempts = [];
      let priorJournal;
      let clockOffset = 0;
      h.handlers.SendUserCascadeMessage = ({ items }, response) => {
        if (!items[0].text) {
          f.user(owned, '/compact');
          f.checkpoint(owned);
        } else {
          sends.push(items);
          if (sends.length <= priorCount) return h.reply(response, 429, { code: 'resource_exhausted' });
          f.user(owned, items[0].text);
          f.model(owned);
        }
        h.reply(response, 200, {});
      };
      f.start({
        timing: { ...timing, nowMs: () => Date.now() + clockOffset },
        readTranscript: key => {
          const current = f.job();
          if (priorCount && current?.resumeAttempt?.outcome === 'rejected') priorJournal ??= current.resumeAttempt;
          return core.readAppCompactTranscript(key);
        },
        sendResume: async key => {
          attempts.push(key.attemptNo);
          if (attempts.length === priorCount + 1) {
            assert.equal(key.authorizeWrite(), true);
            if (mode === 'phase deadline') clockOffset = timing.phaseDeadlineMs + 1;
            else f.add(owned, { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING' });
            const result = await core.sendAppCompactResume(key);
            assert.equal(result.status, 'write_unauthorized');
            return result;
          }
          return core.sendAppCompactResume(key);
        },
      });
      assert.equal((await f.compact(owned)).content[0].text, queued);
      f.model(owned);
      if (mode === 'phase deadline') {
        await until(() => f.job().finishedAtMs !== undefined);
        assert.equal(f.job().phase, 'failed');
        assert.equal(f.job().reason, 'write_unauthorized');
        assert.equal(f.job().resumeAttempt, null);
        assert.equal(f.job().deliveryIssued, undefined);
        assert.deepEqual(attempts, [1]);
        assert.deepEqual(sends, []);
        return;
      }
      await until(() => f.job().reason === 'write_unauthorized' || f.job().reason === 'waiting_for_idle');
      assert.equal(h.source.state.runState, idle);
      assert.equal(sends.length, priorCount);
      assert.equal(f.job().deliveryIssued?.resume ?? 0, priorCount);
      assert.deepEqual(f.job().resumeAttempt, priorCount ? priorJournal : null);

      f.model(owned);
      await until(() => f.job().finishedAtMs !== undefined);
      assert.equal(f.job().reason, 'resumed_in_place');
      assert.deepEqual(attempts, priorCount ? [1, 2, 2] : [1, 1]);
      assert.equal(f.job().deliveryIssued.resume, priorCount + 1);
      assert.equal(f.job().resumeAttempt.count, priorCount + 1);
      assert.deepEqual(sends, Array.from({ length: priorCount + 1 }, () => [{ text: '继续' }]));
    });
  }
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
    f.start({ timing: { ...timing, quietMs, anomalyBudgetMs: 5000, phaseDeadlineMs: 14000 } });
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
    assert.equal(f.job().executionConversationId, owned, f.job().reason);
    // A definite rejection closes both old sends; the existing fallback may then try its two empty-create variants.
    assert.equal(creates, outcome === 'rejected' ? 2 : 0);
    if (outcome === 'started') {
      assert.equal(f.job().phase, 'cancelled');
      assert.equal(f.job().reason, 'prior_source_delivery');
      assert.deepEqual(newSends, []);
    } else {
      assert.equal(f.job().phase, 'completed', f.job().reason);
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
    _meta: { 'compact-switch/card-result': { cardAction: 'app_auto_compact', appStatus: 'queued',
      conversationId: owned, ticket: f.job().ticket } },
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

test('runtime digest frames path, decimal byte length and raw content in frozen order', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-frames-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [file, hex] of [['bin/app-auto-compact.mjs', '00'], ['src/app-handover.mjs', 'c3a9'],
    ['src/core.mjs', '0d0a'], ['src/mcp-runtime.mjs', 'ff0041']]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), Buffer.from(hex, 'hex'));
  }
  assert.equal(appRuntimeDigest(root), 'a9198547303b7748b130ae21b973a22ae82fe15b2192c28447b70f3b3021d399');
  fs.unlinkSync(path.join(root, 'src/core.mjs'));
  assert.equal(appRuntimeDigest(root), undefined);
});

function advanceRuntime(f, { cold = false } = {}) {
  const { manifestPath, registrationRoot, targetRoot } = f.installed;
  const manifest = read(manifestPath);
  if (cold) {
    manifest.env.COMPACT_SWITCH_SIDECAR_REV = `${Date.now()}-${manifest.env.COMPACT_SWITCH_SIDECAR_REV}-previous`;
    core.writeJsonAtomically(manifestPath, manifest);
  }
  fs.appendFileSync(path.join(targetRoot, 'src', 'mcp-runtime.mjs'), '\n// New deployed bytes\n');
  for (const file of [path.join(targetRoot, 'repo-meta.json'), path.join(registrationRoot, 'plugin.json')]) {
    core.writeJsonAtomically(file, { ...read(file), version: '1.6.0' });
  }
  return manifest.env.COMPACT_SWITCH_SIDECAR_REV;
}

function assertNoAppTicket(f) {
  assert.equal(f.job(), undefined);
  assert.deepEqual(fs.readdirSync(path.dirname(f.hostFile)).filter(name => name.startsWith(`${owned}.`)), []);
}

for (const scenario of ['no executor', 'old digest', 'stale manifest only', 'no replacement']) {
  test(`real Sidecar reload fences concurrent requests with ${scenario}`, async t => {
    const f = await fixture(t, { coldMs: scenario === 'no replacement' ? 1800 : 8000, readMs: 40 });
    f.seed(owned);
    const h = await fixtureHost(f);
    h.source.state.runState = running;
    const old = scenario !== 'no executor' ? await launchFixtureWorker(f) : undefined;
    let previous;
    if (scenario === 'old digest' || !old) {
      previous = advanceRuntime(f, { cold: Boolean(old) });
    } else {
      previous = `1.6.1-${'0'.repeat(64)}`;
      const manifest = read(f.installed.manifestPath);
      manifest.env.COMPACT_SWITCH_SIDECAR_REV = previous;
      core.writeJsonAtomically(f.installed.manifestPath, manifest);
    }
    const access = appCompactAccess(core, f.env, f.installed.targetRoot);
    assert.equal(access.reason, undefined);
    assert.equal(access.staleRevision, true);
    assert.equal(access.installed, `${core.PLUGIN_VERSION}-${appRuntimeDigest(f.installed.targetRoot)}`);
    if (old) assert.equal(read(f.hostFile).runtimeDigest === access.runtimeDigest, scenario !== 'old digest');
    const pending = f.compact(owned);
    const revision = await until(() => {
      const marker = read(f.installed.manifestPath).env.COMPACT_SWITCH_SIDECAR_REV;
      return marker !== previous && marker;
    });
    assert.match(revision, /^\d+-\d+\.\d+\.\d+-[a-f0-9]{64}-[\da-f-]{36}$/);
    assert.ok(revision.includes(`-${access.installed}-`));
    const overlapping = f.compact(owned, {}, f.createRuntime());
    await sleep(450);
    assertNoAppTicket(f);
    assert.deepEqual(h.calls, []);
    if (old) {
      assert.equal(old.child.exitCode, null);
      assert.equal(read(f.hostFile).pid, old.child.pid);
    }
    if (scenario === 'no replacement') {
      const replies = await Promise.all([pending, overlapping]);
      for (const reply of replies) assert.equal(reply.structuredContent.reason, 'executor_upgrade_pending');
      assertNoAppTicket(f);
      assert.deepEqual(h.calls, []);
      assert.equal(read(f.installed.manifestPath).env.COMPACT_SWITCH_SIDECAR_REV, revision);
      return;
    }
    const { child } = await launchFixtureWorker(f);
    const replies = await Promise.all([pending, overlapping]);
    for (const reply of replies) {
      assert.equal(reply.structuredContent.appStatus, 'queued');
      assert.equal(reply._meta['compact-switch/card-result'].ticket, f.job().ticket);
    }
    if (old) assert.equal(old.child.exitCode, null);
    const host = read(f.hostFile);
    assert.equal(host.pluginVersion, core.PLUGIN_VERSION);
    assert.equal(host.runtimeDigest, access.runtimeDigest);
    assert.equal(f.job().owner.pid, child.pid);
    assert.equal(f.job().acceptedInstanceId, host.instanceId);
    assert.ok(f.job().receiptConfirmedAtMs);
    assert.equal(read(f.installed.manifestPath).env.COMPACT_SWITCH_SIDECAR_REV, revision);
    assert.equal(fs.readdirSync(path.dirname(f.hostFile)).filter(name => name.startsWith(`${owned}.`)).length, 2);
  });
}

for (const mismatch of ['version', 'digest', 'absent']) {
  test(`a reload timeout leaves no ticket when the executor mismatch is ${mismatch}`, async t => {
    const f = await fixture(t, { coldMs: 350 });
    f.seed(owned);
    let oldReads = 0;
    const live = mismatch !== 'absent';
    const oldWorker = live && f.start({
      getConversation: async () => { oldReads++; return { id: owned, state: { runState: idle } }; },
      sendCompact: assert.fail,
    });
    if (live) assert.equal(oldWorker.started, true);
    const previous = advanceRuntime(f);
    if (mismatch === 'version') {
      // Simulate a registered revision already updated by the installer, while the host is still old.
      const { manifestPath } = f.installed;
      const manifest = read(manifestPath);
      manifest.env.COMPACT_SWITCH_SIDECAR_REV = `${core.PLUGIN_VERSION}-${appRuntimeDigest(f.installed.targetRoot)}`;
      core.writeJsonAtomically(manifestPath, manifest);
      core.writeJsonAtomically(f.hostFile, {
        ...read(f.hostFile), pluginVersion: '1.6.0', runtimeDigest: appRuntimeDigest(f.installed.targetRoot),
      });
    }
    const before = read(f.installed.manifestPath).env.COMPACT_SWITCH_SIDECAR_REV;
    const reasonCode = live ? 'executor_upgrade_pending' : 'executor_not_ready';
    const reasonText = core.appCompactReasonText(reasonCode, true);
    const call = { ...request(owned), method: 'tools/call' };
    const compact = () => f.runtime.handleToolCall('compact_switch_compact', { keep }, call, ui);
    const reply = await compact();
    assert.deepEqual(reply, { content: [{ type: 'text', text: `${unavailable}（${reasonText}）` }],
      _meta: { 'compact-switch/card-result': { cardAction: 'app_auto_compact', appStatus: 'unavailable', reasonCode, reasonText } } });
    const revived = read(f.installed.manifestPath).env.COMPACT_SWITCH_SIDECAR_REV;
    assert.notEqual(revived, previous);
    assert.notEqual(revived, before);
    assertNoAppTicket(f);
    assert.equal(oldReads, 0);
    assert.deepEqual(await compact(), reply);
    assert.equal(read(f.installed.manifestPath).env.COMPACT_SWITCH_SIDECAR_REV, revived);
    await assert.rejects(f.runtime.handleToolCall('compact_switch_consume_ticket', {
      action: 'poll_app_job', conversationId: owned, ticket: '0'.repeat(32),
    }, call, { clientSupportsMcpUi: false }), /Unknown tool/);
  });
}

test('Windows command path casing leaves a valid installation accessible and survives revival',
  { skip: process.platform !== 'win32' }, async t => {
    const f = await fixture(t, { coldMs: 350 });
    f.seed(owned);
    const manifest = read(f.installed.manifestPath);
    const command = manifest.command.replace(/^[a-z]/i, letter =>
      letter === letter.toUpperCase() ? letter.toLowerCase() : letter.toUpperCase());
    assert.notEqual(command, manifest.command);
    core.writeJsonAtomically(f.installed.manifestPath, { ...manifest, command });
    const access = appCompactAccess(core, f.env, f.installed.targetRoot);
    assert.equal(access.reason, undefined);
    assert.equal(access.staleRevision, false);
    assert.equal((await f.compact(owned)).structuredContent.reason, 'executor_not_ready');
    assert.equal(read(f.installed.manifestPath).command, command);
    assert.notEqual(read(f.installed.manifestPath).env.COMPACT_SWITCH_SIDECAR_REV, access.revision);
  });

test('verified original work keeps its queue for 89 minutes and closes at the 90-minute wall', async t => {
  for (const mode of ['resume', 'handover', 'timeout']) await t.test(mode, async t => {
    let now = Date.now();
    const f = await fixture(t, { nowMs: () => now });
    f.seed(owned);
    let runState = running;
    let compacts = 0;
    let resumes = 0;
    let handovers = 0;
    const clock = { nowMs: () => now, pollMs: 1, scanMs: 5000, observationGapMs: 60000,
      quietMs: 0, retryMs: [0, 0], resumeCheckMs: 1 };
    f.start({
      timing: clock,
      getConversation: async () => ({ id: owned, state: { runState } }),
      sendCompact: async () => {
        compacts++;
        if (mode === 'handover') throw Object.assign(new Error('not sent'), { code: 'ECONNREFUSED' });
        f.user(owned, '/compact'); f.checkpoint(owned);
        return { status: 'ok' };
      },
      sendResume: async () => { resumes++; f.user(owned, '继续'); f.model(owned); return { status: 'ok' }; },
      resumeInNewConversation: async ({ evidence }) => {
        handovers++;
        assert.equal(evidence.timing.ticketDeadlineMs, (45 + 89) * 60000);
        assert.equal((await evidence.readSource()).status, 'ok');
        assert.equal(evidence.authorizeWrite(), true);
        return { status: 'completed', newConversationId: 'synthetic-target' };
      },
    });
    assert.equal((await f.compact(owned)).content[0].text, queued);
    await until(() => f.job().sourceProgress?.healthy === 'original');
    for (let minute = 1; minute <= 89; minute++) {
      now += 60000;
      await until(() => f.job().sourceProgress?.sampledAtMs === now || f.job().finishedAtMs != null);
      const job = f.job();
      assert.equal(job.phase, 'waiting', `minute ${minute}: ${job.reason}`);
      assert.equal(job.sourceProgress.abnormalMs, 0);
      if ([6, 12, 45, 89].includes(minute)) {
        assert.deepEqual(await pollAppCard(f, job.ticket), waitingReason('waiting_for_idle'));
        assert.deepEqual([compacts, resumes, handovers], [0, 0, 0]);
      }
    }
    if (mode === 'timeout') now += 60000;
    else { f.model(owned); runState = idle; }
    await until(() => f.job().finishedAtMs != null);
    const job = f.job();
    assert.equal(job.reason, mode === 'timeout' ? 'original_turn_timeout' :
      mode === 'resume' ? 'resumed_in_place' : 'resumed_in_new_conversation');
    assert.deepEqual([compacts, resumes, handovers],
      mode === 'timeout' ? [0, 0, 0] : mode === 'resume' ? [1, 1, 0] : [2, 0, 1]);
  });
});

test('follow-up notices preserve the ticket reason and can only be claimed by a later user turn', async t => {
  for (const reason of ['waiting_for_idle', 'waiting_for_resume_input', 'waiting_for_transcript']) {
    await t.test(reason, async t => {
      const f = await fixture(t);
      f.seed(owned);
      const { key, owner, job } = acceptedUnsentAppTicket(f);
      const landed = reason === 'waiting_for_transcript';
      if (landed) {
        f.user(owned, '/compact');
        const checkpointStepIndex = f.checkpoint(owned);
        core.updateAppCompactJob({ ...key, owner, update: () => ({ checkpointStepIndex,
          compactAttempt: { count: 1, watermark: job.armedAtStepIndex, outcome: 'submitted' } }) });
      }
      core.updateAppCompactJob({ ...key, owner, update: () => ({ phase: 'failed', reason, finishedAtMs: Date.now() }) });
      const hook = fields => core.evaluateHookPayload({ hookEventName: 'PreInvocation', conversationId: owned, ...fields }, f.env)
        .injectSteps?.[0]?.systemMessage.systemMessage ?? '';
      hook(); await f.status(owned);
      assert.equal(f.job().unappliedReminderAtMs, undefined);
      f.user(owned, '/compact');
      hook({ lastUserInput: '/compact' });
      assert.equal(f.job().unappliedReminderAtMs, undefined);
      f.user(owned, 'new explicit request');
      hook({ systemMessage: { systemMessage: 'background event' } });
      assert.equal(f.job().unappliedReminderAtMs, undefined);
      f.add(owned, { source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'SDK hint' });
      const first = reason === 'waiting_for_idle' ? hook() : await f.status(owned);
      assert.ok(first.includes(core.appCompactReasonText(reason, true, landed)));
      assert.ok(first.includes(landed ? '上次压缩已落盘，续跑未核实' : '上次压缩未生效'));
      const claimed = f.job().unappliedReminderAtMs;
      assert.ok(claimed);
      assert.doesNotMatch(hook(), /上次压缩/);
      assert.doesNotMatch(await f.status(owned), /上次压缩/);
      assert.equal(f.job().unappliedReminderAtMs, claimed);
    });
  }
});

test('natural recovery requires consumed content, a background event, and its successful model response', async t => {
  for (const mode of ['sdk', 'empty', 'late-sdk', 'model-error', 'spoof', 'takeover']) await t.test(mode, async t => {
    const f = await fixture(t);
    f.seed(owned);
    let compact = 0;
    let resume = 0;
    let state = idle;
    f.start({
      getConversation: async () => ({ id: owned, state: { runState: state } }),
      sendCompact: async () => {
        compact++;
        f.user(owned, '/compact'); f.checkpoint(owned);
        if (mode === 'spoof') f.user(owned, `<CONTEXT_SUMMARY>${keep}</CONTEXT_SUMMARY>`);
        else f.add(owned, { type: 'SYSTEM_MESSAGE', source: 'SYSTEM_SDK', status: 'DONE',
          content: mode === 'empty' || mode === 'late-sdk' ? '' : keep });
        f.add(owned, { type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE', content: 'background result' });
        if (mode === 'takeover') f.user(owned, 'take over');
        f.add(owned, { type: 'PLANNER_RESPONSE', source: 'MODEL', status: mode === 'model-error' ? 'ERROR' : 'DONE',
          tool_calls: [{ name: 'work' }] });
        if (mode === 'late-sdk') f.add(owned, { type: 'SYSTEM_MESSAGE', source: 'SYSTEM_SDK', status: 'DONE', content: keep });
        state = running;
        return { status: 'ok' };
      },
      sendResume: async () => { resume++; return { status: 'ok' }; },
    });
    assert.equal((await f.compact(owned)).content[0].text, queued);
    f.model(owned);
    await until(() => f.job().checkpointStepIndex != null);
    if (mode === 'sdk' || mode === 'takeover' || mode === 'spoof') {
      await until(() => f.job().finishedAtMs != null);
      assert.equal(f.job().reason, mode === 'sdk' ? 'resumed_naturally' : 'user_intervened');
    } else {
      await until(() => f.job().reason === 'waiting_for_idle');
      assert.equal(f.job().finishedAtMs, undefined);
    }
    assert.equal(compact, 1);
    assert.equal(resume, 0);
  });
});

test('sparse background turns use only matching recovery bodies and independently bounded events', async t => {
  for (const mode of ['full', 'summary-marker', 'early-hook', 'role', 'docs', 'board', 'constraints',
    'foreign', 'wrong-step', 'ambiguous-gap', 'different-turn', 'later-checkpoint', 'restart']) await t.test(mode, async t => {
    const f = await fixture(t);
    f.seed(owned);
    const role = 'sample-role';
    const doc = 'Reference: notes.md';
    const board = path.join(f.homeDir, 'progress.md');
    const constraint = 'Preserve the recorded measurements.';
    fs.writeFileSync(board, 'Progress');
    const memory = { role: { role }, docs: { docs: [doc] }, board: { board }, constraints: { constraints: [constraint] } }[mode];
    const expected = { role: core.ROLE_MARK + '\n' + role, docs: doc, board: board.replaceAll('\\', '/'), constraints: constraint }[mode] ?? keep;
    let runState = idle;
    const sends = [];
    f.start({
      getConversation: async () => ({ id: owned, state: { runState } }),
      sendCompact: async () => {
        sends.push('/compact');
        f.user(owned, '/compact');
        if (mode === 'early-hook') {
          const hook = core.evaluateHookPayload({ hookEventName: 'PreInvocation', conversationId: owned,
            contextSummary: '<CONTEXT_SUMMARY>Recent progress</CONTEXT_SUMMARY>' }, f.env);
          assert.ok(hook.injectSteps[0].systemMessage.systemMessage.includes(keep));
        }
        f.checkpoint(owned);
        const trace = core.readAppCompactTranscript({ conversationId: owned, env: f.env }).path;
        const sdk = { step_index: 14, created_at: Date.now(), source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', status: 'DONE' };
        if (mode !== 'early-hook') {
          if (memory) f.add(owned, { ...sdk, content: expected });
          else {
            f.add(owned, { ...sdk, content: mode === 'summary-marker' ? 'head<truncated 200 bytes>tail' : 'excerpt',
              ...(mode !== 'summary-marker' && { truncated_fields: ['content'] }) });
            fs.writeFileSync(path.join(path.dirname(trace), 'transcript_full.jsonl'), JSON.stringify({ ...sdk, content: expected,
              conversation_id: mode === 'foreign' ? 'another-session' : owned, step_index: mode === 'wrong-step' ? 15 : 14 }) + '\n');
          }
        }
        if (mode === 'later-checkpoint') f.add(owned, { step_index: 15, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE' });
        if (mode === 'restart') f.add(owned, { step_index: 15, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
          content: 'All your background tasks have been stopped due to server restart' });
        const event = { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE' };
        f.add(owned, { ...event, step_index: 18, ...(mode === 'different-turn' && { turn_id: 'first' }) });
        f.add(owned, { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
          step_index: mode === 'ambiguous-gap' ? 21 : 19, ...(mode === 'different-turn' && { turn_id: 'other' }) });
        f.add(owned, { ...event, step_index: 22 });
        runState = running;
        return { status: 'ok' };
      },
      sendResume: async () => { sends.push('continue'); return { status: 'ok' }; },
    });
    assert.equal((await f.compact(owned, memory && { keep: '', continuePrompt: '', goal: '', ...memory })).content[0].text, queued);
    f.model(owned);
    const valid = ['full', 'summary-marker', 'early-hook', 'role', 'docs', 'board', 'constraints'].includes(mode);
    if (valid) {
      await until(() => f.job().finishedAtMs != null);
      assert.deepEqual([f.job().phase, f.job().reason], ['completed', 'resumed_naturally']);
    } else {
      await until(() => f.job().checkpointVerifiedAtMs != null && f.job().reason === 'waiting_for_transcript');
      assert.equal(f.job().finishedAtMs, undefined);
    }
    assert.deepEqual(sends, ['/compact']);
  });
});

test('sparse background tool work suspends the anomaly budget until its model completes', async t => {
  let now = Date.now();
  const f = await fixture(t, { nowMs: () => now });
  f.seed(owned);
  let runState = idle;
  const sends = [];
  const add = (step_index, source, type, extra = {}) => f.add(owned, { step_index, source, type, status: 'DONE', ...extra });
  f.start({
    timing: { nowMs: () => now, quietMs: 0, pollMs: 2, scanMs: 10 },
    getConversation: async () => ({ id: owned, state: { runState } }),
    sendCompact: async () => {
      sends.push('/compact');
      f.user(owned, '/compact'); f.checkpoint(owned);
      add(12, 'SYSTEM', 'SYSTEM_MESSAGE');
      add(13, 'MODEL', 'PLANNER_RESPONSE', { tool_calls: [{ name: 'work' }] });
      add(16, 'SYSTEM', 'TOOL_RESULT');
      runState = running;
      return { status: 'ok' };
    },
    sendResume: async () => { sends.push('continue'); return { status: 'ok' }; },
  });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  f.model(owned);
  await until(() => f.job().sourceProgress?.healthy === 'background');
  for (let minute = 0; minute < 7; minute++) {
    now += 60000;
    await until(() => f.job().sourceProgress.sampledAtMs === now);
    assert.equal(f.job().sourceProgress.abnormalMs, 0);
  }
  add(17, 'SYSTEM_SDK', 'SYSTEM_MESSAGE', { content: keep });
  add(18, 'MODEL', 'PLANNER_RESPONSE');
  await until(() => f.job().reason === 'resumed_naturally');
  assert.deepEqual(sends, ['/compact']);
});

test('reissuing compact during a fresh healthy heartbeat keeps the same ticket', async t => {
  let now = Date.now();
  const f = await fixture(t, { nowMs: () => now });
  f.seed(owned);
  f.start({ timing: { nowMs: () => now, pollMs: 5 },
    getConversation: async () => ({ id: owned, state: { runState: running } }) });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  await until(() => f.job().sourceProgress?.healthy === 'original');
  const job = f.job();
  const key = { conversationId: owned, env: f.env };
  const transcript = core.readAppCompactTranscript(key);
  const state = core.loadSessionState(owned, f.env, 'antigravity');
  now += 20000;
  assert.equal(core.issueAppCompactJob({ ...key, transcript, state, nowMs: now,
    timing: { phaseDeadlineMs: 10000 } }).ticket, job.ticket);
  core.updateAppCompactJob({ ...key, ticket: job.ticket, owner: job.owner,
    update: () => ({ createdAtMs: job.createdAtMs - 45 * 60000 + 10000 }) });
  assert.equal((await f.compact(owned, { keep: 'updated content' })).content[0].text, queued);
  assert.deepEqual([f.job().ticket, f.job().finishedAtMs, f.job().state.keep], [job.ticket, undefined, 'updated content']);
});

test('a real host fault closes at 360 seconds after healthy original work', async t => {
  let now = Date.now();
  const f = await fixture(t, { nowMs: () => now });
  f.seed(owned);
  let connected = true;
  const sends = [];
  f.start({ timing: { pollMs: 2, nowMs: () => now },
    getConversation: async () => {
      if (!connected) throw rpc(404);
      return { id: owned, state: { runState: running } };
    },
    sendCompact: async () => { sends.push('compact'); return { status: 'ok' }; },
  });
  assert.equal((await f.compact(owned)).content[0].text, queued);
  await until(() => f.job().sourceProgress?.healthy === 'original');
  now += 60000;
  await until(() => f.job().sourceProgress.healthyMs === 60000);
  connected = false;
  await until(() => f.job().reason === 'waiting_for_host');
  now += 359000;
  await until(() => f.job().sourceProgress.abnormalMs >= 359000);
  assert.equal(f.job().finishedAtMs, undefined);
  now += 1000;
  await until(() => f.job().finishedAtMs != null);
  assert.equal(f.job().reason, 'waiting_for_host');
  assert.equal(f.job().sourceProgress.abnormalMs, 360000);
  assert.deepEqual(sends, []);
});

test('a fresh ticket completes after eight archived misses inherited a sparse old delivery', async t => {
  const f = await fixture(t);
  f.seed(owned);
  const historical = issueWithoutReceipt(f);
  const since = Date.now() - 10 * 60000;
  const event = (step_index, source, type, fields = {}) => f.add(owned, { step_index, source, type, status: 'DONE', ...fields });
  event(2454, 'MODEL', 'PLANNER_RESPONSE');
  event(2455, 'USER_EXPLICIT', 'USER_INPUT', { content: '/compact' });
  event(2456, 'SYSTEM', 'CHECKPOINT');
  event(2459, 'USER_EXPLICIT', 'USER_INPUT', { content: '继续' });
  event(2460, 'MODEL', 'PLANNER_RESPONSE', { status: 'RUNNING' });
  event(2461, 'MODEL', 'PLANNER_RESPONSE');
  const old = { ...historical, createdAtMs: since, finishedAtMs: since + 1000, phase: 'failed', reason: 'waiting_for_transcript',
    compactAttempt: { count: 1, watermark: 2454, outcome: 'submitted' }, checkpointStepIndex: 2456,
    resumeAttempt: { count: 1, watermark: 2456, plain: true, outcome: 'submitted' }, deliveryIssued: { resume: 1 } };
  const ref = { conversationId: owned, ticket: old.ticket, opRef: old.opRef };
  const directory = core.appCompactDirectory(f.env);
  const archived = new Map();
  const archive = job => {
    const file = journalFile(f, job);
    core.writeJsonAtomically(file, job);
    archived.set(file, fs.readFileSync(file));
  };
  archive(old);
  for (let n = 1; n <= 8; n++) {
    const ticket = String(n).padStart(32, '0');
    archive({ ...historical, ticket, opRef: String(n + 8).padStart(32, '0'),
      armedAtStepIndex: 2461, sourceInputStepIndex: 2459, executionConversationId: owned, routingDependencies: [ref],
      createdAtMs: since + n * 2000, finishedAtMs: since + n * 2000 + 1000, phase: 'failed', reason: 'waiting_for_resume_input' });
    core.writeJsonAtomically(path.join(directory, owned + '.current.json'), { conversationId: owned, ticket });
  }
  const host = await fixtureHost(f);
  event(2462, 'USER_EXPLICIT', 'USER_INPUT', { content: 'new task' });
  event(2463, 'MODEL', 'PLANNER_RESPONSE', { tool_calls: [{ name: 'work' }] });
  const sends = [];
  host.handlers.SendUserCascadeMessage = ({ cascadeId, items }, response) => {
    assert.equal(cascadeId, owned);
    const text = items[0].text ?? '/compact';
    sends.push(text);
    if (text === '/compact') {
      event(2465, 'USER_EXPLICIT', 'USER_INPUT', { content: text });
      event(2466, 'SYSTEM', 'CHECKPOINT');
    } else {
      event(2467, 'USER_EXPLICIT', 'USER_INPUT', { content: text });
      event(2468, 'MODEL', 'PLANNER_RESPONSE');
    }
    host.reply(response, 200, {});
  };
  f.start();
  assert.equal((await f.compact(owned)).content[0].text, queued);
  event(2464, 'MODEL', 'PLANNER_RESPONSE');
  await until(() => f.job().finishedAtMs != null);
  assert.equal(f.job().reason, 'resumed_in_place');
  assert.deepEqual(sends, ['/compact', '继续']);
  assert.deepEqual(await pollAppCard(f, f.job().ticket),
    { status: 'confirmed', terminal: true, outcome: 'checkpoint', ...withReason('resumed_in_place', true) });
  for (const [file, bytes] of archived) assert.deepEqual(fs.readFileSync(file), bytes);
});
