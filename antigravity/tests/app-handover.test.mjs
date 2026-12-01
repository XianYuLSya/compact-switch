import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { resumeInNewConversation } from '../src/app-handover.mjs';
import * as core from '../src/core.mjs';

const sourceId = 'source';
const targetId = 'target';
const sourceTitle = '原始标题';
const model = 'gemini-3.5-flash-lite';
const keep = '  保留这一行 🧭\r\n另起一行\n ';
const continuePrompt = '  继续核对\n附注 🚦  ';
const terminal = (step_index, selectedModel = model) =>
  ({ step_index, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', model: selectedModel });
const input = (step_index, content) =>
  ({ step_index, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content });
const idle = 'RUN_STATE_IDLE';
const owner = { pid: process.pid, instanceId: 'sidecar-test' };

async function fixture(t, { projectId = 'source-project', selector = model, displayedModel = model, claim = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'app-handover-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = {
    HOME: home,
    USERPROFILE: home,
    COMPACT_SWITCH_AGY_DIR: path.join(home, 'state'),
    ANTIGRAVITY_PROJECT_ID: 'unrelated-sidecar-project',
    ANTIGRAVITY_CSRF_TOKEN: 'test-token',
  };
  const source = {
    id: sourceId,
    metadata: { projectId, model: selector },
    annotations: { title: sourceTitle, pinned: true, archived: false },
    state: { runState: idle },
  };
  const conversations = new Map([[sourceId, source]]);
  const visits = [];
  const handlers = {};
  let fixtureError;
  const sourceRows = [input(4, '初始请求'), terminal(5, displayedModel)];
  const state = { keep, goal: '总目标\n\n【详细说明】', keepUpdatedAt: 'stored', role: 'reviewer', board: 'board.md' };
  const job = core.issueAppCompactJob({ conversationId: sourceId, state, transcript: { lastStepIndex: 4 }, continuePrompt, env });
  const key = { conversationId: sourceId, ticket: job.ticket, env };
  const readJob = () => core.readAppCompactJob(key);
  const run = (evidence = {}) => resumeInNewConversation({
    ...key, state: { keep: '传参中的陈旧 keep' },
    evidence: { owner, authorizeWrite: () => true, ...evidence },
  });
  const prompt = core.buildAppHandoverPrompt({ job });

  function write(id, rows) {
    const file = path.join(home, '.gemini', 'antigravity', 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, rows.map(row => JSON.stringify(row) + '\n').join(''), 'utf8');
    return file;
  }
  function addTarget(body, rows) {
    const target = {
      id: targetId,
      metadata: { projectId, tags: body.tags },
      annotations: { title: body.title },
      state: { runState: 'RUN_STATE_RUNNING' },
    };
    conversations.set(targetId, target);
    if (rows) write(targetId, rows);
    return target;
  }
  const writes = () => visits.filter(({ method }) =>
    ['CreateConversation', 'UpdateConversation', 'SendUserCascadeMessage'].includes(method));

  function reply(response, body, status = 200) {
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  }
  const server = http.createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      const method = request.url.split('/').at(-1);
      visits.push({ method, body });
      assert.equal(request.headers['x-antigravity-csrf-token'], 'test-token');
      if (handlers[method]) {
        handlers[method](body, response);
      } else if (method === 'GetConversation') {
        const conversation = conversations.get(body.conversationId);
        if (conversation) reply(response, { conversation });
        else reply(response, {}, 404);
      } else if (method === 'ListConversations') {
        reply(response, { conversations: [...conversations.values()] });
      } else if (method === 'CreateConversation') {
        reply(response, { conversation: addTarget(body, [input(0, body.prompt[0].text), terminal(1, displayedModel)]) });
      } else if (method === 'UpdateConversation') {
        Object.assign(source.annotations, body.annotations);
        reply(response, {});
      } else if (method === 'SendUserCascadeMessage') {
        reply(response, {});
      } else {
        assert.fail(`Unexpected fixture method ${method}`);
      }
    } catch (error) {
      response.destroy();
      fixtureError = error;
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  t.after(() => assert.ifError(fixtureError));
  env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${server.address().port}`;
  write(sourceId, sourceRows);
  if (claim) assert.equal(core.claimAppCompactJob({ ...key, owner }).status, 'ok');
  return { addTarget, conversations, env, handlers, job, key, prompt, readJob, reply, run, source, sourceRows, state, visits, write, writes };
}

async function runInExitingWorker(f) {
  const script = `
    import { claimAppCompactJob } from ${JSON.stringify(new URL('../src/core.mjs', import.meta.url).href)};
    import { resumeInNewConversation } from ${JSON.stringify(new URL('../src/app-handover.mjs', import.meta.url).href)};
    const owner = { pid: process.pid, instanceId: 'first-process' };
    const key = { conversationId: 'source', ticket: process.argv[1], owner, env: process.env };
    if (claimAppCompactJob(key).status !== 'ok') process.exit(2);
    const run = () => resumeInNewConversation({ ...key, evidence: { owner, authorizeWrite: () => true } });
    console.log(JSON.stringify([await run(), await run()]));
  `;
  const result = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, f.job.ticket],
    { env: { ...process.env, ...f.env }, timeout: 5000 });
  return JSON.parse(result.stdout);
}

test('persists intent before creation, copies the full native prompt and marks only the source title', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const file = core.saveSessionState(sourceId, { keep: '源状态保留', pendingContinuePrompt: '源状态指令' }, f.env);
  const before = fs.readFileSync(file, 'utf8');
  f.handlers.CreateConversation = (body, response) => {
    const intent = f.readJob().createIntent;
    assert.equal(intent.opRef, f.job.opRef);
    assert.equal(intent.stage, 'submitted');
    assert.equal(intent.projectId, f.source.metadata.projectId);
    assert.equal(intent.tag, `compact-switch-${f.job.opRef}`);
    f.reply(response, { conversation: f.addTarget(body, [input(0, f.prompt), terminal(1)]) });
  };
  assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
  assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
  assert.deepEqual(f.writes(), [
    { method: 'CreateConversation', body: {
      projectId: 'source-project', title: sourceTitle + '（续）', model,
      tags: [`compact-switch-${f.job.opRef}`], prompt: [{ text: f.prompt }],
    } },
    { method: 'UpdateConversation', body: { conversationId: sourceId, annotations: { title: sourceTitle + '（已交接）' } } },
  ]);
  assert.equal(Buffer.from(f.prompt.split(`\n${core.KEEP_MARK}\n`)[1].split('\n\n【压缩前预设')[0]).toString('hex'),
    Buffer.from(keep).toString('hex'));
  assert.ok(f.prompt.endsWith(continuePrompt));
  assert.ok(!f.prompt.includes(f.job.ticket));
  assert.equal(f.readJob().newConversationId, targetId);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  const next = core.loadSessionState(targetId, f.env);
  for (const [key, value] of Object.entries(f.state)) assert.equal(next[key], value);
  assert.equal(next.appHandover.opRef, f.job.opRef);
  assert.equal(next.pendingHandoverCleanup, undefined);
  assert.equal(f.source.annotations.pinned, true);
  assert.equal(f.source.annotations.archived, false);
});

test('target hook can bind and start before a lost response while the transcript is still being written', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  f.handlers.CreateConversation = (body, response) => {
    const target = f.addTarget(body);
    target.metadata.tags = [];
    assert.deepEqual(core.evaluateHookPayload({
      conversationId: targetId, lastUserInput: body.prompt[0].text, hookEventName: 'PreInvocation',
    }, f.env), {});
    const state = core.loadSessionState(targetId, f.env);
    state.keep = '目标的新 keep';
    state.goal = '目标已接新任务';
    core.saveSessionState(targetId, state, f.env);
    target.annotations.title = '用户为目标改的新标题';
    response.destroy();
  };
  assert.equal((await f.run()).status, 'waiting');
  assert.equal(f.readJob().newConversationId, targetId);
  assert.equal((await f.run()).reason, 'target_prompt_pending');
  f.write(targetId, [input(0, f.prompt), terminal(1), input(2, '新任务')]);
  assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
  const state = core.loadSessionState(targetId, f.env);
  assert.equal(state.keep, '目标的新 keep');
  assert.equal(state.goal, '目标已接新任务');
  assert.equal(f.conversations.get(targetId).annotations.title, '用户为目标改的新标题');
  assert.deepEqual(f.writes().map(({ method }) => method), ['CreateConversation', 'UpdateConversation']);
  assert.ok(!f.visits.some(({ method }) => method === 'ListConversations'));
});

test('a restarted owner waits through delayed tag visibility and binds only the matching source-project first turn', { timeout: 10000 }, async t => {
  const f = await fixture(t, { claim: false });
  const tag = `compact-switch-${f.job.opRef}`;
  let bodyForTarget;
  f.handlers.CreateConversation = (body, response) => {
    bodyForTarget = body;
    response.destroy();
  };
  f.conversations.set('other-project', { id: 'other-project', metadata: { projectId: 'other', tags: [tag] } });
  f.conversations.set('other-tag', { id: 'other-tag', metadata: { ...f.source.metadata, tags: [tag + '-other'] } });
  const old = await runInExitingWorker(f);
  assert.deepEqual(old.map(result => result.reason), ['creation_unconfirmed', 'creation_unconfirmed']);
  assert.equal(core.claimAppCompactJob({ ...f.key, owner }).status, 'ok');
  f.handlers.ListConversations = (_body, response) => f.reply(response, {}, 401);
  assert.equal((await f.run()).reason, 'permission_denied');
  delete f.handlers.ListConversations;
  assert.equal((await f.run()).reason, 'creation_unconfirmed');
  f.addTarget(bodyForTarget, [input(0, f.prompt.replace(keep, '被修改的 keep')), terminal(1)]);
  const target = f.conversations.get(targetId);
  f.handlers.GetConversation = (body, response) => {
    const conversation = f.conversations.get(body.conversationId);
    f.reply(response, { conversation: body.conversationId === targetId
      ? { ...conversation, metadata: { ...target.metadata, tags: [] } }
      : conversation });
  };
  assert.equal((await f.run()).reason, 'target_tag_unconfirmed');
  delete f.handlers.GetConversation;
  assert.equal((await f.run()).reason, 'target_prompt_mismatch');
  assert.equal(f.readJob().newConversationId, undefined);
  f.write(targetId, [input(0, f.prompt), terminal(1, 'different-model')]);
  assert.equal((await f.run()).reason, 'target_model_mismatch');
  f.write(targetId, [input(0, f.prompt), terminal(1)]);
  assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
  assert.deepEqual(f.writes().map(({ method }) => method), ['CreateConversation', 'UpdateConversation']);
  assert.ok(!f.visits.some(({ body }) => ['other-project', 'other-tag'].includes(body.conversationId)));
});

test('the first target prompt needs a started turn and same-model proof before the next user input', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  f.handlers.CreateConversation = (body, response) => {
    const target = f.addTarget(body, [input(0, f.prompt)]);
    target.state.runState = idle;
    target.metadata.model = model;
    f.reply(response, { conversation: target });
  };
  assert.equal((await f.run()).reason, 'target_turn_pending');
  const target = f.conversations.get(targetId);
  target.state.runState = 'RUN_STATE_RUNNING';
  assert.equal((await f.run()).reason, 'target_model_unconfirmed');
  const next = { ...input(2, '新任务'), source: 'OTHER_USER_INPUT' };
  f.write(targetId, [input(0, f.prompt), next, terminal(3)]);
  assert.equal((await f.run()).reason, 'target_turn_pending');
  f.write(targetId, [next, input(3, f.prompt), terminal(4)]);
  assert.equal((await f.run()).reason, 'target_prompt_mismatch');
  f.write(targetId, [{ ...input(0, f.prompt), turn_id: 'first-turn' }, { ...terminal(1), turn_id: 'other-turn' }]);
  assert.equal((await f.run()).reason, 'target_model_unconfirmed');
  f.write(targetId, [input(0, f.prompt), terminal(1, 'different-model'), next, terminal(3)]);
  assert.equal((await f.run()).reason, 'target_model_mismatch');
  assert.equal(f.readJob().newConversationId, undefined);
  assert.deepEqual(f.writes().map(({ method }) => method), ['CreateConversation']);
  f.write(targetId, [input(0, f.prompt), terminal(1), next, terminal(3, 'different-model')]);
  assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
  assert.deepEqual(f.writes().map(({ method }) => method), ['CreateConversation', 'UpdateConversation']);
});

test('a definite model rejection can only switch to the proven equivalent selector', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  f.handlers.CreateConversation = (body, response) => {
    if (body.model === model) f.reply(response, { message: 'Unsupported model' }, 400);
    else f.reply(response, { conversation: f.addTarget(body, [input(0, f.prompt), terminal(1)]) });
  };
  assert.equal((await f.run()).reason, 'model_rejected');
  assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
  const creates = f.writes().filter(({ method }) => method === 'CreateConversation');
  assert.deepEqual(creates.map(({ body }) => body.model), [model, 'flash_lite']);
  assert.ok(creates.every(({ body }) => body.projectId === f.source.metadata.projectId));
  assert.deepEqual(creates[0].body.tags, creates[1].body.tags);
});

test('the observed host metadata without a model selector uses the verified flash_lite alias', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  delete f.source.metadata.model;
  assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
  assert.equal(f.writes()[0].body.model, 'flash_lite');
});

test('a host without selectors tries the exact other model evidenced by the source transcript', { timeout: 10000 }, async t => {
  const originalModel = 'recorded-model-exact-id';
  const f = await fixture(t, { displayedModel: originalModel });
  delete f.source.metadata.model;
  assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
  assert.equal(f.writes()[0].body.model, originalModel);
});

test('a rejected original model leaves the full job for the sidecar source wake', { timeout: 10000 }, async t => {
  const originalModel = 'previous-but-unavailable';
  const f = await fixture(t, { selector: originalModel, displayedModel: originalModel });
  f.handlers.CreateConversation = (_body, response) => f.reply(response, { message: 'model is not available' }, 400);
  assert.equal((await f.run()).reason, 'model_rejected');
  assert.equal((await f.run()).reason, 'source_model_unavailable');
  assert.equal((await f.run()).reason, 'source_model_unavailable');
  assert.equal(f.readJob().createIntent.reason, 'source_model_unavailable');
  assert.equal(f.readJob().createIntent.stage, 'model_unavailable');
  assert.deepEqual(f.readJob().state, f.job.state);
  assert.equal(f.readJob().finishedAtMs, undefined);
  assert.deepEqual(f.writes().map(({ method }) => method), ['CreateConversation']);
  assert.equal(f.source.annotations.title, sourceTitle);
});

test('an existing delegated wake is observed without repeating its write', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  core.updateAppCompactJob({ ...f.key, owner, update: () => ({
    createIntent: { opRef: f.job.opRef, stage: 'model_unavailable', wake: { sentAfter: 5 } },
  }) });
  const text = core.appCompactResumeText({ opRef: f.job.opRef, purpose: 'source_model_unavailable' });
  assert.equal((await f.run()).reason, 'source_wake_pending');
  f.write(sourceId, [...f.sourceRows, input(7, text)]);
  assert.equal((await f.run()).reason, 'source_wake_pending');
  f.source.state.runState = 'RUN_STATE_RUNNING';
  f.write(sourceId, [...f.sourceRows, input(7, text), { ...input(8, 'unrelated input'), source: 'SYSTEM_SDK' }, terminal(9)]);
  assert.equal((await f.run()).reason, 'source_wake_pending');
  f.write(sourceId, [...f.sourceRows, input(7, text), terminal(8)]);
  assert.deepEqual(await f.run(), { status: 'waiting', reason: 'source_wake_observed' });
  assert.deepEqual(f.writes(), []);
});

test('source marking retries a known failure and only appends its marker once', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  f.handlers.UpdateConversation = (_body, response) => f.reply(response, { code: 'resource_exhausted' }, 429);
  assert.equal((await f.run()).status, 'waiting');
  assert.equal(f.readJob().newConversationId, targetId);
  delete f.handlers.UpdateConversation;
  assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
  assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
  assert.equal(f.source.annotations.title, sourceTitle + '（已交接）');
  assert.deepEqual(f.writes().map(({ method }) => method), ['CreateConversation', 'UpdateConversation', 'UpdateConversation']);
});

test('a source title edited after a failed mark is preserved on retry', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  f.handlers.UpdateConversation = (_body, response) => f.reply(response, {}, 503);
  assert.equal((await f.run()).status, 'waiting');
  f.source.annotations.title = '原会话的新用户标题';
  assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
  assert.equal(f.source.annotations.title, '原会话的新用户标题');
  assert.deepEqual(f.writes().map(({ method }) => method), ['CreateConversation', 'UpdateConversation']);
});

test('an uncertain source mark reconciles the late title without sending another write', { timeout: 10000 }, async t => {
  for (const reply of [(f, response) => f.reply(response, {}, 503), (_f, response) => response.destroy()]) {
    const f = await fixture(t);
    let annotations;
    f.handlers.UpdateConversation = (body, response) => {
      annotations = body.annotations;
      reply(f, response);
    };
    assert.equal((await f.run()).reason, 'source_title_pending');
    assert.equal((await f.run()).reason, 'source_title_pending');
    assert.equal(f.readJob().newConversationId, targetId);
    Object.assign(f.source.annotations, annotations);
    assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
    assert.deepEqual(f.writes().map(({ method }) => method), ['CreateConversation', 'UpdateConversation']);
  }
});

test('a rejected write never switches selectors or sends a fallback on authentication failure or an unrelated 400', { timeout: 10000 }, async t => {
  for (const [code, message] of [[403, 'Unsupported model'], [400, 'Malformed request']]) {
    await t.test(String(code), async t => {
      const f = await fixture(t);
      f.handlers.CreateConversation = (_body, response) => f.reply(response, { message }, code);
      assert.equal((await f.run()).reason, 'creation_unconfirmed');
      assert.equal((await f.run()).reason, 'creation_unconfirmed');
      assert.deepEqual(f.writes().map(({ method }) => method), ['CreateConversation']);
    });
  }
});

test('a new authorized worker can recover a creation rejected by the old authorization', { timeout: 10000 }, async t => {
  for (const code of [401, 403]) {
    await t.test(String(code), async t => {
      const f = await fixture(t, { claim: false });
      f.handlers.CreateConversation = (_body, response) => f.reply(response, {
        code: code === 401 ? 'unauthenticated' : 'permission_denied',
      }, code);
      const old = await runInExitingWorker(f);
      assert.deepEqual(old.map(result => result.reason), ['permission_denied', 'permission_denied']);
      assert.equal(f.readJob().createIntent.rejectedBy, 'first-process');
      assert.deepEqual(f.writes().map(({ method }) => method), ['CreateConversation']);

      assert.equal(core.claimAppCompactJob({ ...f.key, owner }).status, 'ok');
      delete f.handlers.CreateConversation;
      assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
      assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
      assert.deepEqual(f.writes().map(({ method }) => method), ['CreateConversation', 'CreateConversation', 'UpdateConversation']);
      assert.deepEqual(f.writes()[0].body.tags, f.writes()[1].body.tags);
    });
  }
});

test('a verified creation limit retries after backoff with the same ticket and marker', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  f.handlers.CreateConversation = (_body, response) => f.reply(response, { code: 'resource_exhausted' }, 429);
  assert.equal((await f.run()).reason, 'creation_rate_limited');
  const first = f.readJob().createIntent;
  assert.ok(first.retryAtMs > now);
  now = first.retryAtMs - 1;
  assert.equal((await f.run()).reason, 'creation_rate_limited');
  assert.equal(f.writes().length, 1);
  now += 1;
  f.handlers.ListConversations = (_body, response) => f.reply(response, { nextPageToken: 'incomplete' });
  assert.equal((await f.run()).reason, 'creation_unconfirmed');
  assert.equal(f.writes().length, 1);
  delete f.handlers.ListConversations;
  assert.equal((await f.run()).reason, 'creation_rate_limited');
  const second = f.readJob().createIntent;
  assert.ok(second.retryAtMs - now > first.rateLimitDelayMs);
  now = second.retryAtMs;
  delete f.handlers.CreateConversation;
  assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
  assert.deepEqual(f.writes().map(({ method }) => method), [
    'CreateConversation', 'CreateConversation', 'CreateConversation', 'UpdateConversation',
  ]);
  assert.ok(f.writes().slice(0, 3).every(({ body }) => body.tags[0] === first.tag));
});

test('an ambiguous 429 reconciles the unique tag and does not create again', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  let createBody;
  f.handlers.CreateConversation = (body, response) => {
    createBody = body;
    f.reply(response, { message: 'Unconfirmed' }, 429);
  };
  assert.equal((await f.run()).reason, 'creation_unconfirmed');
  assert.equal((await f.run()).reason, 'creation_unconfirmed');
  assert.equal(f.readJob().createIntent.stage, 'submitted');
  assert.deepEqual(f.writes().map(({ method }) => method), ['CreateConversation']);
  f.addTarget(createBody, [input(0, f.prompt), terminal(1)]);
  assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
  assert.deepEqual(f.writes().map(({ method }) => method), ['CreateConversation', 'UpdateConversation']);
});

test('creation checks live write authorization after reading the source', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  let authorized = true;
  f.handlers.GetConversation = (_body, response) => {
    authorized = false;
    f.reply(response, { conversation: f.source });
  };
  assert.equal((await f.run({ authorizeWrite: () => authorized })).reason, 'write_unauthorized');
  delete f.handlers.GetConversation;
  assert.equal((await f.run({ authorizeWrite: undefined })).reason, 'write_unauthorized');
  assert.equal((await f.run({ authorizeWrite: async () => true })).reason, 'write_unauthorized');
  assert.equal(f.readJob().createIntent.stage, 'ready');
  assert.deepEqual(f.writes(), []);

  authorized = true;
  assert.deepEqual(await f.run({ authorizeWrite: () => authorized }), { status: 'completed', newConversationId: targetId });
  assert.deepEqual(f.writes().map(({ method }) => method), ['CreateConversation', 'UpdateConversation']);
});

test('marking rechecks authorization after reading both conversations', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  let authorized = true;
  let sourceReads = 0;
  f.handlers.GetConversation = (body, response) => {
    if (body.conversationId === sourceId && ++sourceReads === 2) authorized = false;
    f.reply(response, { conversation: f.conversations.get(body.conversationId) });
  };
  assert.equal((await f.run({ authorizeWrite: () => authorized })).reason, 'write_unauthorized');
  assert.equal(f.readJob().newConversationId, targetId);
  assert.deepEqual(f.writes().map(({ method }) => method), ['CreateConversation']);
  assert.equal(f.source.annotations.title, sourceTitle);

  delete f.handlers.GetConversation;
  authorized = true;
  assert.deepEqual(await f.run({ authorizeWrite: () => authorized }), { status: 'completed', newConversationId: targetId });
  assert.deepEqual(f.writes().map(({ method }) => method), ['CreateConversation', 'UpdateConversation']);
});

test('a foreign, busy, cancelled, unowned or replaced source ticket cannot write', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  f.handlers.GetConversation = (_body, response) => f.reply(response, {}, 404);
  assert.equal((await f.run()).reason, 'conversation_unavailable');
  delete f.handlers.GetConversation;
  f.source.state.runState = 'RUN_STATE_RUNNING';
  assert.equal((await f.run()).reason, 'source_not_idle');
  f.source.state.runState = 'RUN_STATE_CANCELLING';
  assert.equal((await f.run()).status, 'superseded');
  assert.equal((await resumeInNewConversation({ ...f.key, evidence: { owner: { ...owner, instanceId: 'other' } } })).reason,
    'not_owner');
  core.issueAppCompactJob({ conversationId: sourceId, state: f.state, env: f.env });
  assert.equal((await f.run()).status, 'superseded');
  assert.deepEqual(f.writes(), []);
});

test('a new user turn observed after target creation stops marking the old source', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  f.handlers.CreateConversation = (body, response) => {
    const target = f.addTarget(body, [input(0, f.prompt), terminal(1)]);
    f.write(sourceId, [...f.sourceRows, input(6, '新用户的工作')]);
    f.reply(response, { conversation: target });
  };
  assert.deepEqual(await f.run(), { status: 'superseded', reason: 'source_user_input' });
  assert.deepEqual(f.writes().map(({ method }) => method), ['CreateConversation']);
  assert.equal(f.source.annotations.title, sourceTitle);
  assert.equal(f.readJob().createIntent.responseId, targetId);
});

test('a late native checkpoint or in-place resume wins before a new conversation is created', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const update = patch => core.updateAppCompactJob({ ...f.key, owner, update: () => patch });
  const afterCompact = [...f.sourceRows, input(6, '/compact'), input(7, '/compact')];
  update({ compactAttempt: { count: 2, firstWatermark: 5, watermark: 6 } });
  f.write(sourceId, [...afterCompact, { step_index: 8, type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE' }]);
  assert.equal((await f.run()).reason, 'source_checkpoint_observed');
  assert.equal(f.readJob().createIntent, undefined);
  update({ resumeAttempt: { firstWatermark: 8, watermark: 8, purpose: 'resume' } });
  const text = core.appCompactResumeText({ opRef: f.job.opRef });
  f.write(sourceId, [...afterCompact, { step_index: 8, type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE' }, input(9, text)]);
  assert.equal((await f.run()).reason, 'source_resume_unconfirmed');
  f.write(sourceId, [...afterCompact, { step_index: 8, type: 'CHECKPOINT', source: 'SYSTEM', status: 'DONE' },
    input(9, text), terminal(10)]);
  assert.deepEqual(await f.run(), { status: 'completed', reason: 'source_resumed' });
  assert.deepEqual(f.writes(), []);
});

test('the fallback rejects stale or contradictory exhaustion evidence for the same resume', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const update = patch => core.updateAppCompactJob({ ...f.key, owner, update: () => patch });
  const text = core.appCompactResumeText({ opRef: f.job.opRef });
  const observedAtMs = Date.now();
  const copies = [...f.sourceRows, input(6, text), input(7, text)];
  update({ resumeAttempt: { firstWatermark: 5, watermark: 7, purpose: 'resume', count: 3 } });
  f.write(sourceId, copies);
  assert.deepEqual(await f.run(), { status: 'waiting', reason: 'source_resume_unconfirmed' });

  update({ resumeExhausted: { stepIndex: 7, observedAtMs, basis: 'not_delivered' } });
  f.write(sourceId, [...copies, input(8, text)]);
  assert.deepEqual(await f.run(), { status: 'waiting', reason: 'source_resume_unconfirmed' });
  assert.equal(f.readJob().createIntent, undefined);
  assert.deepEqual(f.writes(), []);

  update({ resumeExhausted: { stepIndex: 8, observedAtMs: observedAtMs + 1, basis: 'not_delivered' } });
  assert.equal((await f.run()).reason, 'source_resume_unconfirmed');
  update({ resumeExhausted: {
    stepIndex: 8, observedAtMs: observedAtMs + 1, basis: 'turn_failed', inputStepIndexes: [6, 7, 8],
  } });
  assert.equal((await f.run()).reason, 'source_resume_unconfirmed');
  f.write(sourceId, [...f.sourceRows, ...[6, 7, 8].map(step => ({ ...input(step, text), status: 'FAILED' }))]);
  assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
  assert.deepEqual(f.writes().map(({ method }) => method), ['CreateConversation', 'UpdateConversation']);
});

test('a quiet source with no input still needs a definitive resume delivery failure', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const attempt = { count: 4, firstWatermark: 5, watermark: 5, purpose: 'resume' };
  const update = (outcome, deliveryPolicy) => core.updateAppCompactJob({ ...f.key, owner, update: () => ({
    resumeAttempt: { ...attempt, outcome, deliveryPolicy },
    resumeExhausted: { stepIndex: 5, observedAtMs: Date.now(), basis: 'not_delivered' },
  }) });
  update('unknown');
  assert.equal((await f.run()).reason, 'source_resume_unconfirmed');
  assert.deepEqual(f.writes(), []);
  update('rejected', 1);
  assert.equal((await f.run()).reason, 'source_resume_unconfirmed');
  assert.deepEqual(f.writes(), []);
  update('rejected', 2);
  assert.deepEqual(await f.run(), { status: 'completed', newConversationId: targetId });
  assert.deepEqual(f.writes().map(({ method }) => method), ['CreateConversation', 'UpdateConversation']);
});

test('a model turn that started before a repeated resume takes precedence over exhaustion and further inputs', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  core.updateAppCompactJob({ ...f.key, owner, update: () => ({
    resumeAttempt: { firstWatermark: 5, watermark: 8, purpose: 'resume', count: 4 },
    resumeExhausted: { stepIndex: 9, observedAtMs: Date.now() },
  }) });
  const text = core.appCompactResumeText({ opRef: f.job.opRef });
  f.write(sourceId, [...f.sourceRows, input(6, text), terminal(7), input(9, text), input(10, '用户继续新工作')]);
  assert.deepEqual(await f.run(), { status: 'completed', reason: 'source_resumed' });
  assert.deepEqual(f.writes(), []);
});

test('a repeated resume needs a scoped planner step even when the conversation is running', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  core.updateAppCompactJob({ ...f.key, owner, update: () => ({
    resumeAttempt: { firstWatermark: 5, watermark: 7, purpose: 'resume', count: 4 },
    resumeExhausted: { stepIndex: 8, observedAtMs: Date.now() },
  }) });
  const text = core.appCompactResumeText({ opRef: f.job.opRef });
  const copies = [...f.sourceRows, input(6, text), input(8, text)];
  f.source.state.runState = 'RUN_STATE_RUNNING';
  f.write(sourceId, copies);
  assert.equal((await f.run()).reason, 'source_resume_unconfirmed');
  f.write(sourceId, [...copies, { ...terminal(9), status: 'RUNNING' }]);
  assert.deepEqual(await f.run(), { status: 'completed', reason: 'source_resumed' });

  f.source.state.runState = idle;
  const otherRef = f.job.opRef[0] === '0' ? '1'.repeat(32) : '0'.repeat(32);
  f.write(sourceId, [...copies, input(9, core.appCompactResumeText({ opRef: otherRef })), terminal(10)]);
  assert.deepEqual(await f.run(), { status: 'superseded', reason: 'source_user_input' });
  assert.deepEqual(f.writes(), []);
});

test('an unresolved project or incomplete transcript yields no new conversation', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const projectId = f.source.metadata.projectId;
  delete f.source.metadata.projectId;
  assert.equal((await f.run()).reason, 'source_project_unconfirmed');
  f.source.metadata.projectId = projectId;
  const transcriptPath = f.write(sourceId, f.sourceRows);
  fs.appendFileSync(transcriptPath, '{"step_index":');
  assert.equal((await f.run()).reason, 'source_transcript_unavailable');
  assert.deepEqual(f.writes(), []);
});

test('a source without a project or proven model keeps its work for the sidecar wake', { timeout: 10000 }, async t => {
  for (const [label, options, intentReason] of [
    ['empty project', { projectId: null }, 'source_project_unavailable'],
    ['missing model evidence', { displayedModel: null }, 'source_model_unconfirmed'],
    ['selector and model conflict', { selector: 'different-model' }, 'source_model_unconfirmed'],
  ]) {
    await t.test(label, async t => {
      const f = await fixture(t, options);
      assert.equal((await f.run()).reason, 'source_model_unavailable');
      assert.equal((await f.run()).reason, 'source_model_unavailable');
      assert.equal(f.readJob().createIntent.reason, intentReason);
      assert.equal(f.readJob().createIntent.stage, 'model_unavailable');
      assert.deepEqual(f.readJob().state, f.job.state);
      assert.equal(f.readJob().finishedAtMs, undefined);
      assert.deepEqual(f.writes(), []);
    });
  }
});
