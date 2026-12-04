import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { readAppCompactTargetResolution, resumeInNewConversation } from '../src/app-handover.mjs';
import * as core from '../src/core.mjs';

const sourceId = 'source';
const targetId = 'target';
const sourceTitle = '原始标题';
const projectId = 'source-project';
const model = 'gemini-3.5-flash-lite';
const keep = '  保留这一行 🧭\r\n另起一行\n ';
const continuePrompt = '  继续核对\n附注 🚦  ';
const terminal = (step_index, selectedModel = model) =>
  ({ step_index, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', model: selectedModel });
const input = (step_index, content, source = 'USER_EXPLICIT') =>
  ({ step_index, type: 'USER_INPUT', source, status: 'DONE', content });
const idle = 'RUN_STATE_IDLE';
const running = 'RUN_STATE_RUNNING';
const owner = core.createAppCompactOwner();
const clock = { quietMs: 120, observationGapMs: 60, retryMs: [120, 240], phaseDeadlineMs: 1200, anomalyBudgetMs: 600 };

async function fixture(t, { claim = true, selector = model, sourceModel = model, withStage = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'app-handover-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = {
    HOME: home, USERPROFILE: home, COMPACT_SWITCH_AGY_DIR: path.join(home, 'state'),
    ANTIGRAVITY_PROJECT_ID: 'unrelated-sidecar-project', ANTIGRAVITY_CSRF_TOKEN: 'test-token',
  };
  let now = Date.now();
  const timing = { ...clock, nowMs: () => now };
  const source = {
    id: sourceId, metadata: { projectId, model: selector },
    annotations: { title: sourceTitle, pinned: true, archived: false }, state: { runState: idle },
  };
  const conversations = new Map([[sourceId, source]]);
  const visits = [];
  const handlers = {};
  const sourceRows = [input(4, '初始请求'), terminal(5, sourceModel)];
  const state = { keep, goal: '总目标\n\n【详细说明】', keepUpdatedAt: 'stored', role: 'reviewer', board: 'board.md' };
  if (withStage) {
    const root = path.join(home, 'work-workflow');
    const roleDir = path.join(root, 'team', state.role);
    env.COMPACT_SWITCH_SKILL_DIR = root;
    state.board = path.join(home, 'board.md');
    fs.mkdirSync(roleDir, { recursive: true });
    fs.writeFileSync(path.join(roleDir, '角色.md'), '审查员角色原文');
    fs.writeFileSync(path.join(roleDir, 'doing.md'), '  施工单关原话\r\n末行  ');
    fs.writeFileSync(state.board, '# 项目-doing阶段\n当前看板内容');
  }
  const job = core.issueAppCompactJob({
    conversationId: sourceId, state, transcript: { lastStepIndex: 4 }, continuePrompt, env, nowMs: now,
  });
  const key = { conversationId: sourceId, ticket: job.ticket, env };
  const readJob = () => core.readAppCompactJob(key);
  const run = (evidence = {}) => resumeInNewConversation({
    ...key, evidence: { owner, timing, authorizeWrite: () => true, ...evidence },
  });
  const tick = (ms, evidence) => {
    now += ms;
    return run(evidence);
  };
  const write = (id, rows) => {
    const file = path.join(home, '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, rows.map(row => JSON.stringify(row) + '\n').join(''), 'utf8');
    return file;
  };
  const addTarget = (body, id = targetId) => {
    const target = {
      id, metadata: { projectId: body.projectId, tags: body.tags },
      annotations: { title: body.title, archived: false }, state: { runState: idle },
    };
    conversations.set(id, target);
    return target;
  };
  const reply = (response, body, status = 200) => {
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  };
  const writes = () => visits.filter(({ method }) =>
    ['CreateConversation', 'UpdateConversation', 'SendUserCascadeMessage'].includes(method));
  const methods = () => writes().map(({ method }) => method);
  let fixtureError;
  const server = http.createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      const method = request.url.split('/').at(-1);
      visits.push({ method, body });
      assert.equal(request.headers['x-antigravity-csrf-token'], 'test-token');
      if (handlers[method]) {
        await handlers[method](body, response);
      } else if (method === 'GetConversation') {
        const conversation = conversations.get(body.conversationId);
        if (conversation) reply(response, { conversation });
        else reply(response, {}, 404);
      } else if (method === 'ListConversations') {
        reply(response, { conversations: [...conversations.values()] });
      } else if (method === 'CreateConversation') {
        assert.ok(!Object.hasOwn(body, 'prompt'));
        reply(response, { conversation: addTarget(body) });
      } else if (method === 'SendUserCascadeMessage') {
        write(body.cascadeId, [input(0, body.items[0].text), terminal(1, sourceModel)]);
        reply(response, {});
      } else if (method === 'UpdateConversation') {
        assert.equal(body.conversationId, sourceId);
        Object.assign(source.annotations, body.annotations);
        reply(response, {});
      } else {
        assert.fail(`Unexpected fixture method ${method}`);
      }
    } catch (error) {
      fixtureError = error;
      response.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  t.after(() => assert.ifError(fixtureError));
  env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${server.address().port}`;
  write(sourceId, sourceRows);
  if (claim) assert.equal(core.claimAppCompactJob({ ...key, owner }).status, 'ok');
  return {
    addTarget, conversations, env, handlers, job, key, owner, readJob, reply, run, tick, timing,
    source, sourceRows, state, visits, write, writes, methods,
    prompt: () => core.buildAppHandoverPrompt({ job }),
    legacyPrompt: () => core.buildAppHandoverPrompt({ job }).replace('\n', ` source=${job.conversationId} ref=${job.opRef}\n`),
  };
}

async function runInExitingWorker(f, count, advance = 0) {
  const script = `
    import { claimAppCompactJob, createAppCompactOwner } from ${JSON.stringify(new URL('../src/core.mjs', import.meta.url).href)};
    import { resumeInNewConversation } from ${JSON.stringify(new URL('../src/app-handover.mjs', import.meta.url).href)};
    const owner = createAppCompactOwner();
    const key = { conversationId: 'source', ticket: process.argv[1], env: process.env };
    if (claimAppCompactJob({...key, owner}).status !== 'ok') process.exit(2);
    const timing = {...${JSON.stringify(clock)}, nowMs: () => Number(process.argv[2])};
    const results = [];
    for (let index = 0; index < ${count}; index++) {
      results.push(await resumeInNewConversation({...key, evidence:{owner,timing,authorizeWrite:()=>true}}));
    }
    console.log(JSON.stringify(results));
  `;
  const result = await promisify(execFile)(process.execPath,
    ['--input-type=module', '-e', script, f.job.ticket, String(f.timing.nowMs() + advance)],
    { env: { ...process.env, ...f.env }, timeout: 5000, windowsHide: true });
  return JSON.parse(result.stdout);
}

async function createAndSelect(f) {
  assert.equal((await f.run()).reason, 'creation_confirmed');
  assert.equal((await f.run()).reason, 'target_selected');
}

async function reachTarget(f) {
  await createAndSelect(f);
  assert.equal((await f.run()).reason, 'target_turn_pending');
}

test('an empty creation is followed by a fenced task prompt and a verified source title mark', async t => {
  const f = await fixture(t, { selector: undefined });
  delete f.source.metadata.model;
  const sourceFile = core.saveSessionState(sourceId, { keep: '原状态' }, f.env);
  const before = fs.readFileSync(sourceFile, 'utf8');
  f.handlers.CreateConversation = (body, response) => {
    const intent = f.readJob().createIntent;
    assert.equal(intent.mode, 'empty');
    assert.equal(intent.opRef, f.job.opRef);
    assert.equal(intent.attempts[0].outcome, 'unknown');
    assert.deepEqual(body, { projectId, model: 'flash_lite', title: sourceTitle + '（续）', tags: [intent.tag] });
    f.reply(response, { conversation: f.addTarget(body) });
  };
  f.handlers.SendUserCascadeMessage = (body, response) => {
    assert.equal(f.readJob().executionConversationId, targetId);
    assert.equal(f.readJob().targetAttempt.attempts[0].count, 1);
    assert.equal(f.readJob().newConversationId, undefined);
    assert.equal(f.source.annotations.title, sourceTitle);
    assert.equal(body.cascadeId, targetId);
    assert.doesNotMatch(body.items[0].text, /\b(?:source|ref|attempt)=/);
    assert.deepEqual(body.items, [{ text: f.prompt(1) }]);
    assert.equal(body.items[0].text.split(keep).length, 2);
    assert.ok(body.items[0].text.endsWith(continuePrompt));
    assert.ok(!body.items[0].text.includes(f.job.ticket));
    f.write(targetId, [input(0, f.prompt(1)), terminal(1)]);
    f.reply(response, {});
  };
  await reachTarget(f);
  assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
  assert.deepEqual(f.methods(), ['CreateConversation', 'SendUserCascadeMessage', 'UpdateConversation']);
  assert.equal(f.source.annotations.title, sourceTitle + '（已交接）');
  assert.equal(f.source.annotations.pinned, true);
  assert.equal(f.source.annotations.archived, false);
  assert.equal(fs.readFileSync(sourceFile, 'utf8'), before);
  const next = core.loadSessionState(targetId, f.env);
  for (const [key, value] of Object.entries(f.state)) assert.equal(next[key], value);
  assert.equal(next.appHandover.opRef, f.job.opRef);
  assert.ok(next.appHandover.firstPromptDeliveredAtMs > 0);
});

test('the first plain target prompt uses local binding for hooks, cancellation and routing inheritance', async t => {
  const f = await fixture(t);
  let prompt;
  f.handlers.SendUserCascadeMessage = (body, response) => {
    prompt = body.items[0].text;
    const pre = {
      hookEventName: 'PreInvocation', lastUserInput: prompt,
      contextSummary: '<CONTEXT_SUMMARY>Do not inject over the first handover message</CONTEXT_SUMMARY>',
    };
    assert.deepEqual(core.evaluateHookPayload({ ...pre, conversationId: 'unbound' }, f.env), {});
    assert.equal(core.loadSessionState('unbound', f.env).appHandover, undefined);
    assert.equal(core.loadSessionState('unbound', f.env).autoGoal, undefined);
    assert.deepEqual(core.evaluateHookPayload({ ...pre, conversationId: targetId }, f.env), {});
    const binding = core.loadSessionState(targetId, f.env);
    assert.equal(binding.keep, keep);
    assert.equal(binding.autoGoal, undefined);
    assert.equal(binding.appHandover.sourceTicket, f.job.ticket);
    assert.equal(binding.appHandover.firstPromptDeliveredAtMs, undefined);
    f.reply(response, {});
  };
  await reachTarget(f);
  const inherited = core.issueAppCompactJob({
    conversationId: targetId, state: core.loadSessionState(targetId, f.env),
    transcript: core.readAppCompactTranscript({ conversationId: targetId, env: f.env }), env: f.env,
  });
  assert.equal(inherited.executionConversationId, targetId);
  assert.deepEqual(inherited.routingDependencies, [{ conversationId: sourceId, ticket: f.job.ticket, opRef: f.job.opRef }]);
  const transcriptPath = f.write(targetId, [input(0, prompt)]);
  assert.deepEqual(core.evaluateHookPayload({
    hookEventName: 'Stop', conversationId: targetId, transcriptPath, fullyIdle: true,
    lastUserInput: prompt, terminationReason: 'USER_CANCELED',
  }, f.env), {});
  assert.deepEqual(f.readJob().targetStops, [{ stepIndex: 0, outcome: 'cancelled' }]);
  assert.deepEqual(await f.run(), { status: 'superseded', reason: 'target_cancelled' });
  assert.deepEqual(await readAppCompactTargetResolution({ job: f.readJob(), env: f.env }),
    { status: 'settled', reason: 'target_turn_settled', newConversationId: targetId });
  assert.deepEqual(f.methods(), ['CreateConversation', 'SendUserCascadeMessage']);
});

test('automatic App handover delivers the role, stage and board exactly once on the first target turn', async t => {
  const f = await fixture(t, { withStage: true });
  const roleDir = path.join(f.env.COMPACT_SWITCH_SKILL_DIR, 'team', f.state.role);
  const stage = path.join(roleDir, 'doing.md');
  const files = [
    ['角色卡 reviewer', 'team/reviewer/角色.md', path.join(roleDir, '角色.md')],
    ['阶段单关 reviewer/doing', 'team/reviewer/doing.md', stage],
    ['看板顶', 'board.md', f.state.board],
  ].map(([label, rel, file]) => ({
    label, rel, version: createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 8),
    body: fs.readFileSync(file, 'utf8'),
  }));
  const workspace = [
    `【已原样注入文件清单】角色：reviewer｜${files.map(({ label, rel, version }) =>
      `${label}（${rel}，版本 ${version}，完整）`).join('；')}`,
    ...files.map(({ label, rel, version, body }) => `――― ${label}（${rel}｜版本 ${version}｜完整）―――\n${body}`),
  ].join('\n\n');
  f.handlers.SendUserCascadeMessage = (body, response) => {
    const prompt = body.items[0].text;
    assert.ok(prompt.includes(workspace));
    assert.ok(!prompt.includes(f.env.HOME) && !prompt.includes(f.job.ticket) && !prompt.includes(f.job.opRef));
    assert.equal(prompt.split('施工单关原话').length, 2);
    const restored = core.evaluateHookPayload({
      hookEventName: 'PreInvocation', conversationId: targetId, lastUserInput: prompt,
      contextSummary: '<CONTEXT_SUMMARY>Already delivered recovery</CONTEXT_SUMMARY>',
    }, f.env);
    assert.deepEqual(restored, {});
    assert.equal(core.loadSessionState(targetId, f.env).board, f.state.board);
    // Receipt attribution still matches the sent body after the live stage file changes.
    fs.writeFileSync(stage, '修改后的阶段原话');
    f.write(targetId, [input(0, prompt), terminal(1)]);
    f.reply(response, {});
  };
  await reachTarget(f);
  assert.deepEqual(core.pollAppCompactJob(f.key), { status: 'waiting', terminal: false });
  assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
  core.updateAppCompactJob({ ...f.key, owner: f.owner, update: () => ({ phase: 'completed', finishedAtMs: Date.now() }) });
  assert.deepEqual(core.pollAppCompactJob(f.key), { status: 'confirmed', terminal: true, outcome: 'handover' });
  assert.deepEqual(f.methods(), ['CreateConversation', 'SendUserCascadeMessage', 'UpdateConversation']);
});

test('a legacy handover inherits the source board only into the same or an unbound role', async t => {
  const f = await fixture(t, { withStage: true });
  core.saveSessionState(sourceId, f.state, f.env);
  const lastUserInput = core.buildHandoverPrompt({ conversationId: sourceId, state: f.state, env: f.env });
  for (const role of [undefined, 'reviewer', 'builder']) {
    const id = role || 'unbound';
    core.saveSessionState(id, { role }, f.env);
    core.evaluateHookPayload({ hookEventName: 'SessionStart', conversationId: id, lastUserInput }, f.env);
    const state = core.loadSessionState(id, f.env);
    assert.equal(state.role, role || 'reviewer');
    assert.equal(state.board, role === 'builder' ? undefined : f.state.board);
  }
});

test('steps 0 and 2 cannot confirm the first target turn while step 1 is missing', async t => {
  for (const userTakesOver of [false, true]) await t.test(String(userTakesOver), async t => {
    const f = await fixture(t);
    f.handlers.SendUserCascadeMessage = (_body, response) => {
      f.write(targetId, [input(0, f.prompt(1)), terminal(2)]);
      f.reply(response, {});
    };
    await reachTarget(f);
    assert.equal((await f.run()).reason, 'target_steps_unconfirmed');
    assert.equal(f.readJob().newConversationId, undefined);
    assert.equal(f.source.annotations.title, sourceTitle);
    const step = userTakesOver ? input(1, '另一个原生输入', 'SYSTEM_SDK') :
      { step_index: 1, type: 'TOOL_RESULT', source: 'SYSTEM', status: 'DONE' };
    f.write(targetId, [input(0, f.prompt(1)), terminal(2), step]);
    const result = await f.run();
    assert.equal(result.status, userTakesOver ? 'superseded' : 'completed');
    assert.equal(f.methods().includes('UpdateConversation'), !userTakesOver);
    assert.equal(f.methods().filter(method => method === 'SendUserCascadeMessage').length, 1);
  });
});

test('permanent target gaps exhaust the anomaly budget with no retry or source title write', async t => {
  const f = await fixture(t);
  f.handlers.SendUserCascadeMessage = (_body, response) => {
    f.write(targetId, [input(0, f.prompt(1)), terminal(2)]);
    f.reply(response, {});
  };
  await reachTarget(f);
  assert.equal((await f.run()).abnormal, true);
  assert.equal((await f.tick(400)).reason, 'target_steps_unconfirmed');
  assert.deepEqual(await f.tick(200), {
    status: 'exhausted', reason: 'target_steps_unconfirmed', newConversationId: targetId,
  });
  assert.deepEqual(f.methods(), ['CreateConversation', 'SendUserCascadeMessage']);
});

test('same-model proof excludes a foreign native turn and a different model', async t => {
  const f = await fixture(t);
  await reachTarget(f);
  f.write(targetId, [
    { ...input(0, f.prompt(1)), turn_id: 'owned' },
    { ...terminal(1), turn_id: 'foreign' },
  ]);
  assert.equal((await f.run()).status, 'waiting');
  assert.equal(f.readJob().newConversationId, undefined);
  f.write(targetId, [input(0, f.prompt(1)), terminal(1, 'other-model')]);
  assert.equal((await f.run()).reason, 'target_model_mismatch');
  assert.equal(f.source.annotations.title, sourceTitle);
  f.write(targetId, [input(0, f.prompt(1)), terminal(1)]);
  assert.equal((await f.run()).status, 'completed');
});

test('definite rejection traverses a 1,001-item project after restart and a transient page error', async t => {
  const f = await fixture(t, { claim: false });
  const items = Array.from({ length: 1001 }, (_, i) => ({ id: `other-${i}`, metadata: { projectId, tags: [] } }));
  const pages = [];
  let rateLimited = true;
  f.handlers.ListConversations = ({ pageToken, pageSize }, response) => {
    assert.equal(pageSize, 100);
    const page = Number(pageToken ?? 0);
    pages.push(page);
    if (rateLimited && page === 10) return f.reply(response, {}, 429);
    const end = (page + 1) * pageSize;
    f.reply(response, {
      conversations: items.slice(page * pageSize, end),
      ...(end < items.length ? { nextPageToken: String(page + 1) } : {}),
    });
  };
  f.handlers.CreateConversation = (_body, response) => f.reply(response, { code: 'resource_exhausted' }, 429);
  assert.equal((await runInExitingWorker(f, 1))[0].reason, 'rate_limited');
  assert.equal((await runInExitingWorker(f, 2, 120))[1].reason, 'creation_scan_unavailable');
  assert.deepEqual(pages, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(f.readJob().createIntent.scan.nextPageToken, '10');
  assert.equal(core.claimAppCompactJob({ ...f.key, owner }).status, 'ok');
  rateLimited = false;
  delete f.handlers.CreateConversation;
  assert.equal((await f.tick(120)).reason, 'creation_confirmed');
  assert.equal(pages.at(-1), 10);
  assert.equal(pages.length, 12);
  assert.equal((await f.run()).reason, 'creation_scan_pending');
  assert.equal((await f.run()).reason, 'target_selected');
  assert.equal((await f.run()).reason, 'target_turn_pending');
  assert.equal((await f.run()).status, 'completed');
  assert.deepEqual(f.methods(), ['CreateConversation', 'CreateConversation', 'SendUserCascadeMessage', 'UpdateConversation']);
});

test('the second empty scan must reach its last page before a creation can be repeated', async t => {
  const f = await fixture(t);
  let createRequest;
  f.handlers.CreateConversation = (body, response) => {
    createRequest = body;
    response.destroy();
  };
  let publish = false;
  const pages = [];
  f.handlers.ListConversations = ({ pageToken }, response) => {
    const page = +(pageToken ?? 0);
    pages.push(page);
    const conversations = page === 10 && publish ? [f.addTarget(createRequest)] : [];
    f.reply(response, { conversations, ...(page < 10 ? { nextPageToken: String(page + 1) } : {}) });
  };
  assert.equal((await f.run()).reason, 'creation_unconfirmed');
  assert.equal((await f.run()).reason, 'creation_scan_pending');
  assert.equal((await f.run()).reason, 'creation_visibility_wait');
  assert.equal(f.readJob().createIntent.scan.emptyAtMs, f.timing.nowMs());
  assert.equal((await f.tick(119)).reason, 'creation_visibility_wait');
  assert.equal(pages.length, 11);
  publish = true;
  assert.equal((await f.tick(1)).reason, 'creation_scan_pending');
  assert.equal((await f.run()).reason, 'target_selected');
  assert.equal(pages.length, 22);
  assert.equal(pages.at(-1), 10);
  assert.equal((await f.run()).reason, 'target_turn_pending');
  assert.equal((await f.run()).status, 'completed');
  assert.deepEqual(f.methods(), ['CreateConversation', 'SendUserCascadeMessage', 'UpdateConversation']);
});

test('cursor loops cannot produce an empty scan, a replacement, or a source wake', async t => {
  const f = await fixture(t);
  f.handlers.CreateConversation = (_body, response) => response.destroy();
  f.handlers.ListConversations = (_body, response) => f.reply(response, { conversations: [], nextPageToken: 'loop' });
  assert.equal((await f.run()).reason, 'creation_unconfirmed');
  assert.equal((await f.run()).reason, 'creation_scan_incomplete');
  assert.equal(f.readJob().createIntent.scan.emptyAtMs, null);
  assert.equal((await f.tick(599)).reason, 'creation_scan_incomplete');
  assert.deepEqual(await f.tick(1), { status: 'exhausted', reason: 'creation_scan_incomplete' });
  assert.deepEqual(f.methods(), ['CreateConversation']);
});

test('two empty candidates, including a late first response, get exactly one task destination', async t => {
  const f = await fixture(t);
  let original;
  f.handlers.CreateConversation = (body, response) => {
    assert.equal(body.prompt, undefined);
    if (!original) {
      original = body;
      response.destroy();
    } else {
      f.addTarget(original, 'late-first');
      f.reply(response, { conversation: f.addTarget(body) });
    }
  };
  assert.equal((await f.run()).reason, 'creation_unconfirmed');
  assert.equal((await f.run()).reason, 'creation_visibility_wait');
  assert.equal((await f.tick(120)).reason, 'creation_confirmed');
  const selected = await Promise.all([f.run(), f.run()]);
  assert.equal(selected.filter(result => result.reason === 'target_selected').length, 1);
  assert.deepEqual(f.readJob().createIntent.extraTargetIds, ['late-first']);
  await Promise.all([f.run(), f.run()]);
  assert.equal((await f.run()).status, 'completed');
  assert.deepEqual(f.writes().filter(({ method }) => method === 'SendUserCascadeMessage')
    .map(({ body }) => body.cascadeId), [targetId]);
  assert.equal(core.readAppCompactTranscript({ conversationId: 'late-first', env: f.env }).missing, true);
  assert.equal(core.loadSessionState('late-first', f.env).appHandover, undefined);
});

test('a competing source selection wins the ticket lock before target selection can send', async t => {
  const f = await fixture(t);
  assert.equal((await f.run()).reason, 'creation_confirmed');
  f.handlers.GetConversation = ({ conversationId }, response) => {
    if (conversationId === targetId) {
      assert.equal(core.updateAppCompactJob({ ...f.key, owner, update: () => ({ phase: 'source_wake' }) }).status, 'ok');
      assert.equal(core.selectAppCompactExecution({ ...f.key, owner, executionConversationId: sourceId }).status, 'ok');
    }
    f.reply(response, { conversation: f.conversations.get(conversationId) });
  };
  assert.equal((await f.run()).reason, 'execution_conflict');
  assert.deepEqual(await f.run(), { status: 'exhausted', reason: 'execution_already_selected' });
  assert.equal(f.readJob().executionConversationId, sourceId);
  assert.deepEqual(f.methods(), ['CreateConversation']);
});

test('creating twice without a target delegates wake only after two complete scans per unknown write', async t => {
  const f = await fixture(t);
  f.handlers.CreateConversation = (_body, response) => response.destroy();
  assert.equal((await f.run()).reason, 'creation_unconfirmed');
  assert.equal((await f.run()).reason, 'creation_visibility_wait');
  assert.equal((await f.tick(120)).reason, 'creation_unconfirmed');
  assert.equal((await f.run()).reason, 'creation_visibility_wait');
  assert.equal((await f.tick(119)).reason, 'creation_visibility_wait');
  f.source.state.runState = running;
  assert.equal((await f.tick(1)).reason, 'source_not_idle');
  f.source.state.runState = idle;
  assert.deepEqual(await f.run(), { status: 'exhausted', reason: 'source_model_unavailable' });
  assert.equal(f.readJob().executionConversationId, undefined);
  assert.equal(f.visits.filter(({ method }) => method === 'ListConversations').length, 4);
  assert.deepEqual(f.methods(), ['CreateConversation', 'CreateConversation']);
});

test('a locked target survives owner exit and a lost first prompt response', async t => {
  const f = await fixture(t, { claim: false });
  f.handlers.SendUserCascadeMessage = (body, response) => {
    assert.equal(body.cascadeId, targetId);
    assert.equal(f.readJob().executionConversationId, targetId);
    assert.equal(f.readJob().deliveryIssued.target, 1);
    f.write(targetId, [input(0, f.prompt(1)), terminal(1)]);
    response.destroy();
  };
  const old = await runInExitingWorker(f, 3);
  assert.deepEqual(old.map(result => result.reason), ['creation_confirmed', 'target_selected', 'target_turn_pending']);
  assert.equal(f.readJob().targetAttempt.attempts[0].outcome, 'unknown');
  assert.equal(core.claimAppCompactJob({ ...f.key, owner }).status, 'ok');
  assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
  assert.deepEqual(f.methods(), ['CreateConversation', 'SendUserCascadeMessage', 'UpdateConversation']);
  assert.equal(f.readJob().targetAttempt.count, 1);
});

test('target retries keep the same plain body and use bounded backoffs and independently observed silence', async t => {
  const f = await fixture(t);
  f.handlers.SendUserCascadeMessage = (_body, response) => response.destroy();
  await reachTarget(f);
  assert.equal((await f.run()).reason, 'target_retry_wait');
  assert.equal((await f.tick(120)).reason, 'target_retry_wait'); // observation gap resets silence
  for (const advance of [60, 59]) assert.equal((await f.tick(advance)).reason, 'target_retry_wait');
  assert.equal((await f.tick(1)).reason, 'target_turn_pending');
  assert.equal(f.readJob().targetAttempt.count, 2);
  assert.equal((await f.run()).reason, 'target_retry_wait');
  for (const advance of [60, 60, 60, 59]) assert.equal((await f.tick(advance)).reason, 'target_retry_wait');
  assert.equal((await f.tick(1)).reason, 'target_turn_pending');
  assert.equal((await f.run()).reason, 'target_retry_wait');
  assert.equal((await f.tick(60)).reason, 'target_retry_wait');
  assert.deepEqual(await f.tick(60), {
    status: 'exhausted', reason: 'target_delivery_exhausted', newConversationId: targetId,
  });
  assert.deepEqual(f.writes().filter(({ method }) => method === 'SendUserCascadeMessage').map(({ body }) => body),
    Array.from({ length: 3 }, () => ({ cascadeId: targetId, items: [{ text: f.prompt() }] })));
});

test('a bare target Stop waits for a submitted plain retry to appear in the transcript', async t => {
  const f = await fixture(t);
  const prompt = f.prompt();
  f.handlers.SendUserCascadeMessage = (_body, response) => {
    f.reply(response, {});
  };
  await reachTarget(f);
  const transcriptPath = f.write(targetId, [input(0, prompt)]);
  assert.equal((await f.run()).reason, 'target_retry_wait');
  assert.equal((await f.tick(60)).reason, 'target_retry_wait');
  assert.equal((await f.tick(60)).reason, 'target_turn_pending');
  assert.deepEqual(f.readJob().targetAttempt.attempts.map(({ watermark, outcome }) => [watermark, outcome]),
    [[-1, 'submitted'], [0, 'submitted']]);

  const stop = {
    hookEventName: 'Stop', conversationId: targetId, transcriptPath, fullyIdle: true,
    lastUserInput: prompt, terminationReason: 'USER_CANCELED',
  };
  core.evaluateHookPayload(stop, f.env);
  assert.equal(f.readJob().targetStops, undefined);
  core.evaluateHookPayload({ ...stop, inputStepIndex: 0 }, f.env);
  assert.deepEqual(f.readJob().targetStops, [{ stepIndex: 0, outcome: 'cancelled' }]);
});

test('a low-index native status change starts a new target quiet window', async t => {
  const f = await fixture(t);
  const trail = { step_index: 1, type: 'TOOL_RESULT', source: 'SYSTEM', status: 'DONE' };
  const first = input(0, f.prompt(1));
  f.handlers.SendUserCascadeMessage = (_body, response) => {
    f.write(targetId, [{ ...first, status: 'REJECTED' }, trail]);
    response.destroy();
  };
  await reachTarget(f);
  assert.equal((await f.run()).reason, 'target_retry_wait');
  assert.equal((await f.tick(60)).reason, 'target_retry_wait');
  f.write(targetId, [first, trail]);
  assert.equal((await f.tick(60)).reason, 'target_retry_wait');
  assert.equal((await f.tick(60)).reason, 'target_retry_wait');
  assert.equal((await f.tick(60)).reason, 'target_turn_pending');
  assert.equal(f.writes().filter(({ method }) => method === 'SendUserCascadeMessage').length, 2);
});

test('the first source title update and its retry stay bounded after target proof', async t => {
  for (const changedByUser of [false, true]) await t.test(String(changedByUser), async t => {
    const f = await fixture(t);
    f.handlers.UpdateConversation = (_body, response) => response.destroy();
    await reachTarget(f);
    assert.equal((await f.run()).reason, 'source_title_pending');
    assert.equal(f.readJob().newConversationId, targetId);
    assert.equal((await f.tick(119)).reason, 'source_title_pending');
    if (changedByUser) f.source.annotations.title = '用户另改标题';
    assert.equal((await f.tick(1)).reason, changedByUser ? 'source_title_changed' : 'source_title_pending');
    if (!changedByUser) {
      assert.equal((await f.tick(120)).reason, 'source_title_unconfirmed');
      assert.equal(f.source.annotations.title, sourceTitle);
    } else {
      assert.equal(f.source.annotations.title, '用户另改标题');
    }
    assert.equal(f.methods().filter(method => method === 'UpdateConversation').length, changedByUser ? 1 : 2);
    assert.equal(f.methods().filter(method => method === 'SendUserCascadeMessage').length, 1);
  });
});

test('an uncertain title response that lands late is reconciled by readback', async t => {
  const f = await fixture(t);
  let annotations;
  f.handlers.UpdateConversation = (body, response) => {
    annotations = body.annotations;
    response.destroy();
  };
  await reachTarget(f);
  assert.equal((await f.run()).reason, 'source_title_pending');
  Object.assign(f.source.annotations, annotations);
  assert.deepEqual(await f.tick(120), { status: 'completed', newConversationId: targetId });
  assert.equal(f.methods().filter(method => method === 'UpdateConversation').length, 1);
});

test('before target dispatch and source title marking, refresh user takeover and live authority', async t => {
  const f = await fixture(t);
  await createAndSelect(f);
  let allowed = false;
  assert.equal((await f.run({ authorizeWrite: () => allowed })).reason, 'write_unauthorized');
  assert.equal(f.readJob().targetAttempt, undefined);
  allowed = true;
  assert.equal((await f.run({ authorizeWrite: () => allowed })).reason, 'target_turn_pending');
  const target = f.conversations.get(targetId);
  f.handlers.GetConversation = (body, response) => {
    if (body.conversationId === targetId && f.readJob().newConversationId) {
      f.source.annotations.title = '读完目标后才改';
    }
    f.reply(response, { conversation: body.conversationId === targetId ? target : f.source });
  };
  assert.equal((await f.run()).reason, 'source_title_changed');
  assert.deepEqual(f.methods(), ['CreateConversation', 'SendUserCascadeMessage']);
});

test('source input posted after empty creation prevents locking a target or sending a task', async t => {
  const f = await fixture(t);
  f.handlers.CreateConversation = (body, response) => {
    f.write(sourceId, [...f.sourceRows, input(6, '用户已接手')]);
    f.reply(response, { conversation: f.addTarget(body) });
  };
  assert.equal((await f.run()).reason, 'creation_confirmed');
  assert.deepEqual(await f.run(), { status: 'superseded', reason: 'source_user_input' });
  assert.equal(f.readJob().executionConversationId, undefined);
  assert.deepEqual(f.methods(), ['CreateConversation']);
});

test('title marking waits for both conversations to leave busy state after a proven target turn', async t => {
  const f = await fixture(t);
  await reachTarget(f);
  const target = f.conversations.get(targetId);
  target.state.runState = running;
  f.write(targetId, [input(0, f.prompt(1)), { ...terminal(1), status: 'RUNNING' }]);
  assert.equal((await f.run()).reason, 'target_not_idle');
  assert.equal(f.readJob().newConversationId, targetId);
  assert.equal(f.source.annotations.title, sourceTitle);
  target.state.runState = idle;
  f.write(targetId, [input(0, f.prompt(1)), terminal(1)]);
  assert.equal((await f.run()).status, 'completed');
});

function writeLegacyJob(f, intent, fields) {
  const file = path.join(core.appCompactDirectory(f.env), `${sourceId}.${f.job.ticket}.json`);
  const { routingPolicy, ...legacy } = f.readJob();
  core.writeJsonAtomically(file, {
    ...legacy, ...fields, phase: 'handover',
    createIntent: {
      opRef: f.job.opRef, tag: `compact-switch-${f.job.opRef}`, stage: 'submitted',
      projectId, sourceTitle, sourceModel: model, model, ...intent,
    },
  });
}

test('legacy submitted work already carried its body and can only be confirmed on its original target', async t => {
  const f = await fixture(t);
  writeLegacyJob(f, { responseId: targetId });
  f.addTarget({ projectId, title: '旧版目标', tags: [] });
  f.write(targetId, [input(0, f.legacyPrompt()), terminal(2)]);
  assert.equal((await f.run()).reason, 'target_steps_unconfirmed');
  assert.equal(f.readJob().newConversationId, undefined);
  assert.deepEqual(f.writes(), []);
  f.write(targetId, [input(0, f.legacyPrompt()), terminal(1)]);
  assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
  assert.deepEqual(f.methods(), ['UpdateConversation']);
});

test('an older early hook binding and source title do not prove target model ownership', async t => {
  const f = await fixture(t);
  writeLegacyJob(f, {}, { newConversationId: targetId });
  f.source.annotations.title += '（已交接）';
  f.addTarget({ projectId, title: '旧版目标', tags: [] });
  f.write(targetId, [input(0, f.legacyPrompt()), terminal(2)]);
  assert.equal((await f.run()).reason, 'target_steps_unconfirmed');
  assert.equal(f.readJob().handoverProgress.verifiedTargetAtMs, undefined);
  f.write(targetId, [input(0, f.legacyPrompt()), terminal(1)]);
  assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
  assert.ok(f.readJob().handoverProgress.verifiedTargetAtMs > 0);
  assert.deepEqual(f.writes(), []);
});

test('unresolved legacy creation crosses restart without creating a target or waking the source', async t => {
  const f = await fixture(t, { claim: false });
  writeLegacyJob(f);
  assert.equal((await runInExitingWorker(f, 1))[0].reason, 'legacy_creation_unconfirmed');
  assert.equal(core.claimAppCompactJob({ ...f.key, owner }).status, 'ok');
  assert.deepEqual(await f.tick(600), { status: 'exhausted', reason: 'legacy_creation_unconfirmed' });
  assert.deepEqual(f.writes(), []);
});

test('a uniquely rediscovered archived legacy target is recorded without dispatching or binding', async t => {
  const f = await fixture(t);
  writeLegacyJob(f);
  const target = f.addTarget({ projectId, tags: [f.readJob().createIntent.tag] });
  target.annotations.archived = true;

  assert.deepEqual(await f.run(), { status: 'superseded', reason: 'target_archived' });
  const recovered = f.readJob();
  assert.equal(recovered.verifiedLegacyTargetId, targetId);
  assert.equal(recovered.settledTargetId, targetId);
  assert.ok(recovered.targetExecutionSettledAtMs >= f.job.createdAtMs);
  assert.equal(recovered.newConversationId, undefined);
  assert.equal(recovered.createIntent.responseId, undefined);
  assert.deepEqual(f.writes(), []);
});

test('two archived tagged targets cannot settle a legacy ticket by discovery', async t => {
  const f = await fixture(t);
  writeLegacyJob(f);
  for (const id of [targetId, 'duplicate']) {
    f.addTarget({ projectId, tags: [f.readJob().createIntent.tag] }, id).annotations.archived = true;
  }
  assert.equal((await f.run()).reason, 'legacy_target_ambiguous');
  assert.equal(f.readJob().verifiedLegacyTargetId, undefined);
  assert.equal(f.readJob().targetExecutionSettledAtMs, undefined);
  assert.ok(!f.visits.some(({ body }) => [targetId, 'duplicate'].includes(body.conversationId)));
  assert.deepEqual(f.writes(), []);
});

test('passive verification releases a finished legacy ticket from a complete unique scan', async t => {
  const f = await fixture(t);
  writeLegacyJob(f, { scan: { complete: true, pageTokens: [], candidateIds: [targetId] } }, {
    finishedAtMs: f.timing.nowMs(), reason: 'target_archived',
  });
  const target = f.addTarget({ projectId, tags: [f.readJob().createIntent.tag] });
  target.annotations.archived = true;
  const issue = () => core.issueAppCompactJob({ conversationId: sourceId, state: { keep: 'independent work' }, env: f.env });
  assert.equal(issue().issueBlockedReason, 'prior_target_unresolved');

  const result = await readAppCompactTargetResolution({ job: f.readJob(), env: f.env });
  assert.deepEqual(result, { status: 'settled', reason: 'target_archived', newConversationId: targetId });
  assert.equal(core.markAppCompactTargetSettled({ ...f.key, targetId: result.newConversationId }).status, 'ok');
  assert.equal(f.readJob().reason, 'target_archived');
  assert.equal(f.readJob().settledTargetId, targetId);
  assert.notEqual(issue().ticket, f.job.ticket);
  assert.equal((await f.run()).status, 'superseded');
  assert.deepEqual(f.writes(), []);
});

test('passive legacy verification rejects ambiguous scans and a mismatched authoritative identity', async t => {
  const cases = [
    { reason: 'target_unknown', scan: { complete: false, candidateIds: [targetId], nextPageToken: 'next' } },
    { reason: 'target_unknown', scan: { complete: true, pageTokens: [], candidateIds: [targetId, 'duplicate'] } },
    { reason: 'target_unknown', scan: { complete: true, pageTokens: [] } },
    { reason: 'target_unconfirmed', overwrite: { id: 'unrelated' } },
    { reason: 'target_unconfirmed', overwrite: { metadata: { projectId, tags: ['other-tag'] } } },
    { reason: 'target_unconfirmed', overwrite: { metadata: { projectId: 'other-project', tags: [] } } },
  ];
  for (const { reason, scan, overwrite } of cases) await t.test(JSON.stringify(scan ?? overwrite), async t => {
    const f = await fixture(t);
    writeLegacyJob(f, { scan: scan ?? { complete: true, pageTokens: [], candidateIds: [targetId] } }, {
      finishedAtMs: f.timing.nowMs(), reason: 'legacy_creation_unconfirmed',
    });
    let reads = 0;
    const result = await readAppCompactTargetResolution({
      job: f.readJob(), env: f.env,
      getConversation: async () => {
        reads++;
        return {
          id: targetId, annotations: { archived: true },
          metadata: { projectId, tags: [f.readJob().createIntent.tag] }, ...overwrite,
        };
      },
      readTranscript: assert.fail,
    });
    assert.deepEqual(result, { status: 'waiting', reason });
    assert.equal(reads, scan ? 0 : 1);
    assert.equal(f.readJob().targetExecutionSettledAtMs, undefined);
    assert.equal(f.readJob().reason, 'legacy_creation_unconfirmed');
    assert.deepEqual(f.writes(), []);
  });
});

test('a legacy response ID can settle on its attributed cancellation after it reaches IDLE', async t => {
  const f = await fixture(t);
  writeLegacyJob(f, { responseId: targetId });
  const target = f.addTarget({ projectId, tags: [] });
  target.state.runState = 'RUN_STATE_CANCELLING';
  f.write(targetId, [{ ...input(0, f.legacyPrompt()), status: 'CANCELLED' }]);
  const resolve = () => readAppCompactTargetResolution({ job: f.readJob(), env: f.env });
  assert.deepEqual(await resolve(), { status: 'waiting', reason: 'target_not_idle', newConversationId: targetId });
  target.state.runState = idle;
  assert.deepEqual(await resolve(), { status: 'settled', reason: 'target_turn_settled', newConversationId: targetId });
  assert.deepEqual(f.writes(), []);
});

test('definite model rejection can retry the proven alias only after an empty scan and backoff', async t => {
  const f = await fixture(t);
  f.handlers.CreateConversation = (body, response) => {
    assert.equal(body.model, model);
    f.reply(response, { message: 'model is not available' }, 400);
  };
  assert.equal((await f.run()).reason, 'model_rejected');
  assert.equal((await f.tick(119)).reason, 'creation_visibility_wait');
  delete f.handlers.CreateConversation;
  assert.equal((await f.tick(1)).reason, 'creation_confirmed');
  assert.deepEqual(f.writes().map(({ body }) => body.model), [model, 'flash_lite']);
});

test('lack of a supported project or model never creates a different destination', async t => {
  for (const reason of ['project', 'model']) await t.test(reason, async t => {
    const f = await fixture(t);
    if (reason === 'project') f.source.metadata.projectId = null;
    else f.source.metadata.model = 'other-model';
    assert.deepEqual(await f.run(), { status: 'exhausted', reason: 'source_model_unavailable' });
    assert.deepEqual(f.writes(), []);
  });
});

test('a hard stage deadline spans owner takeover even during an otherwise expected quiet window', async t => {
  const f = await fixture(t, { claim: false });
  f.handlers.CreateConversation = (_body, response) => response.destroy();
  const old = await runInExitingWorker(f, 2);
  assert.deepEqual(old.map(result => result.reason), ['creation_unconfirmed', 'creation_visibility_wait']);
  assert.equal(core.claimAppCompactJob({ ...f.key, owner }).status, 'ok');
  const visits = f.visits.length;
  assert.deepEqual(await f.tick(1200), { status: 'exhausted', reason: 'creation_visibility_wait' });
  assert.equal(f.visits.length, visits);
});

test('cross-ticket release requires each potentially delivered target input or authoritative archival', async t => {
  const f = await fixture(t);
  f.handlers.SendUserCascadeMessage = (_body, response) => response.destroy();
  await reachTarget(f);
  assert.equal((await f.run()).reason, 'target_retry_wait');
  assert.equal((await f.tick(60)).reason, 'target_retry_wait');
  assert.equal((await f.tick(60)).reason, 'target_turn_pending');
  f.write(targetId, [input(0, f.prompt(1)), terminal(1)]);
  const resolve = () => readAppCompactTargetResolution({ job: f.readJob(), env: f.env });
  assert.equal((await resolve()).reason, 'target_delivery_unconfirmed');
  f.write(targetId, [input(0, f.prompt(1)), terminal(1), input(2, f.prompt(2)), terminal(3)]);
  assert.equal((await resolve()).status, 'settled');
  f.write(targetId, [input(0, f.prompt(1)), terminal(1)]);
  f.conversations.get(targetId).annotations.archived = true;
  assert.deepEqual(await resolve(), { status: 'settled', reason: 'target_archived', newConversationId: targetId });
});
