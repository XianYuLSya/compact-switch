import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { installAntigravityAppPlugin } from '../install.mjs';
import * as core from '../src/core.mjs';
import { appRuntimeDigest } from '../src/mcp-runtime.mjs';

const conversationId = 'source';
const user = (step_index, content, fields = {}) =>
  ({ step_index, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content, ...fields });
const planner = (step_index, fields = {}) =>
  ({ step_index, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', ...fields });
const summary = stepIndex => user(stepIndex, '<CONTEXT_SUMMARY>synthetic summary</CONTEXT_SUMMARY>', { source: 'SYSTEM' });

async function until(check) {
  const deadline = Date.now() + 2000;
  while (!check() && Date.now() < deadline) await sleep(10);
  assert.ok(check());
}

async function fixture(t, { wake = false, count = 1, legacy = true } = {}) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-turn-attribution-'));
  let worker;
  t.after(async () => {
    await worker?.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });
  const env = { HOME: homeDir, USERPROFILE: homeDir };
  const installed = installAntigravityAppPlugin({ homeDir, nodeExec: process.execPath });
  // Supply the registration and revision written by the matching installer.
  const registration = path.join(installed.registrationRoot, 'plugin.json');
  core.writeJsonAtomically(registration, { ...JSON.parse(fs.readFileSync(registration)), version: core.PLUGIN_VERSION });
  const manifest = JSON.parse(fs.readFileSync(installed.manifestPath));
  manifest.env.COMPACT_SWITCH_SIDECAR_REV = `${core.PLUGIN_VERSION}-${appRuntimeDigest(installed.targetRoot)}`;
  core.writeJsonAtomically(installed.manifestPath, manifest);
  const { startAppAutoCompactWorker } = await import(pathToFileURL(path.join(installed.targetRoot, 'bin/app-auto-compact.mjs')).href);
  const key = { conversationId, env };
  const state = core.loadSessionState(conversationId, env, 'antigravity');
  const createdAtMs = Date.now();
  state.keep = 'synthetic recovery payload';
  state.keepUpdatedAt = new Date(createdAtMs).toISOString();
  state.pendingCompact = { cardAction: 'app_auto_compact', createdAtMs, armedAtStepIndex: 4 };
  core.saveSessionState(conversationId, state, env, 'antigravity');
  const { routingPolicy, ...persisted } = core.issueAppCompactJob({ ...key, state, transcript: { lastStepIndex: 4 }, nowMs: createdAtMs });
  const job = legacy ? persisted : { ...persisted, routingPolicy, executionConversationId: conversationId };
  const file = path.join(core.appCompactDirectory(env), `${conversationId}.${job.ticket}.json`);
  core.writeJsonAtomically(file, job);
  const purpose = wake ? 'source_model_unavailable' : 'resume';
  const phase = wake ? 'source_wake' : 'resume';
  const patch = fields => core.updateAppCompactJob({ ...key, ticket: job.ticket, update: () => fields });
  patch({
    phase,
    ...(legacy && { [wake ? 'sourceWakeAttempt' : 'resumeAttempt']: {
      count, firstWatermark: 4, watermark: count === 1 ? 4 : 6, purpose,
      deliveryPolicy: 1, sentAtMs: createdAtMs, observeUntilMs: createdAtMs, outcome: 'submitted',
    } }),
  });

  const transcriptPath = path.join(homeDir, '.gemini', 'antigravity', 'brain', conversationId,
    '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  const write = (...rows) => fs.writeFileSync(transcriptPath,
    rows.map(row => JSON.stringify(row) + '\n').join(''), 'utf8');
  const text = !legacy ? '继续' : `【压缩开关 · 自动续跑】 ref=${job.opRef}。${wake
    ? '原模型暂时无法新建会话，请在本会话继续当前任务。' : '请按恢复的内容继续当前任务。'}`;
  const stop = fields => core.evaluateHookPayload({
    hookEventName: 'Stop', conversationId, transcriptPath, fullyIdle: true,
    lastUserInput: text, terminationReason: 'ERROR', ...fields,
  }, env);
  const read = () => core.readAppCompactJob(key);
  const effects = [];
  const start = () => {
    worker = startAppAutoCompactWorker({ env, dependencies: {
      // Poll native evidence without advancing the retry clock.
      isHost: () => true, timing: { pollMs: 8, nowMs: () => createdAtMs },
      getConversation: async () => ({ id: conversationId, state: { runState: 'RUN_STATE_IDLE' } }),
      sendCompact: async () => { effects.push('compact'); return { status: 'ok' }; },
      sendResume: async ({ purpose: nextPurpose }) => { effects.push(nextPurpose); return { status: 'ok' }; },
      resumeInNewConversation: async () => { effects.push('handover'); return { status: 'waiting' }; },
    } });
    assert.equal(worker.started, true);
  };
  return { env, write, text, stop, read, start, patch, effects };
}

async function assertWaiting(f, reason = 'waiting_for_new_turn') {
  await until(() => f.read().reason === reason || f.read().finishedAtMs !== undefined);
  assert.equal(f.read().reason, reason);
  assert.equal(f.read().finishedAtMs, undefined);
  assert.deepEqual(f.effects, []);
}

async function assertFinished(f, phase, reason) {
  await until(() => f.read().finishedAtMs !== undefined);
  assert.equal(f.read().phase, phase);
  assert.equal(f.read().reason, reason);
  assert.deepEqual(f.effects, []);
}

test('a system input between the resume and a planner response cuts off the resume turn', async t => {
  const f = await fixture(t);
  f.write(user(5, f.text), user(6, 'unrelated native input', { source: 'SYSTEM_SDK' }), planner(7));
  f.start();
  await assertFinished(f, 'cancelled', 'user_intervened');
});

test('a delayed Stop with repeated text leaves the later resume unresolved until evidence arrives', async t => {
  const f = await fixture(t, { count: 2 });
  const first = user(5, f.text);
  const failed = planner(6, { status: 'ERROR' });
  const second = user(7, f.text);
  f.write(first, failed, second);
  f.stop({});
  assert.equal(f.read().resumeStops, undefined);
  f.start();
  await assertWaiting(f);
  f.write(first, failed, second, planner(8));
  await assertFinished(f, 'completed', 'resumed_in_place');
});

test('a late native row either cancels a wake or lets it reach completion', async t => {
  for (const [name, row, phase, reason] of [
    ['a non-summary boundary', user(6, '', { source: 'SYSTEM_SDK' }), 'cancelled', 'user_intervened'],
    ['a compaction summary', summary(6), 'completed', 'resumed_by_source_wake'],
  ]) {
    await t.test(name, async t => {
      const f = await fixture(t, { wake: true });
      const wake = user(5, f.text);
      const response = planner(7);
      f.write(wake, response);
      f.start();
      await assertWaiting(f, 'waiting_for_transcript');
      f.write(wake, response, row);
      await assertFinished(f, phase, reason);
    });
  }
});

test('indexed and turn-scoped Stops preserve both outcomes and reject conflicting identifiers', async t => {
  const f = await fixture(t);
  const first = user(5, f.text, { turn_id: 'old-turn' });
  const second = user(7, f.text, { turnId: 'new-turn' });
  f.write(first);
  f.stop({});
  f.patch({ resumeAttempt: { ...f.read().resumeAttempt, count: 2, watermark: 6 } });
  f.write(first, second);
  f.stop({ inputStepIndex: 5, turnId: 'new-turn', terminationReason: 'USER_CANCELED' });
  assert.deepEqual(f.read().resumeStops, [{ stepIndex: 5, turnId: 'old-turn', outcome: 'failed' }]);
  f.stop({ turnId: 'new-turn' });
  f.stop({ input_step_index: 5, terminationReason: 'USER_CANCELED' });
  f.stop({ turn_id: 'old-turn' });
  assert.deepEqual(f.read().resumeStops, [
    { stepIndex: 5, turnId: 'old-turn', outcome: 'cancelled' },
    { stepIndex: 7, turnId: 'new-turn', outcome: 'failed' },
  ]);
});

test('a bare Stop waits when a newly submitted replay has no native input yet', async t => {
  const f = await fixture(t, { count: 2 });
  f.write(user(5, f.text), planner(6, { status: 'ERROR' }));
  f.stop({});
  assert.equal(f.read().resumeStops, undefined);
  f.stop({ inputStepIndex: 5 });
  assert.deepEqual(f.read().resumeStops, [{ stepIndex: 5, outcome: 'failed' }]);
});

test('a bare Stop cannot cross a non-summary native input with no explicit text', async t => {
  const f = await fixture(t, { wake: true });
  f.write(user(5, f.text, { turn_id: 'wake-turn' }), user(6, 'system follow-up', { source: 'SYSTEM_SDK' }));
  f.stop({ terminationReason: 'USER_CANCELED' });
  assert.equal(f.read().sourceWakeStops, undefined);
  f.stop({ turnId: 'wake-turn', terminationReason: 'USER_CANCELED' });
  assert.deepEqual(f.read().sourceWakeStops, [{ stepIndex: 5, turnId: 'wake-turn', outcome: 'cancelled' }]);
});

test('a planner step carrying an earlier turn ID cannot start a later same-text resume', async t => {
  const f = await fixture(t, { count: 2 });
  const first = user(5, f.text, { turn_id: 'old-turn', status: 'REJECTED' });
  const second = user(7, f.text, { turnId: 'new-turn' });
  const delayed = planner(8, { turn_id: 'old-turn' });
  f.write(first, summary(6), second, delayed);
  f.start();
  await assertWaiting(f);
  f.write(first, summary(6), second, delayed, planner(9, { turn_id: 'new-turn' }));
  await assertFinished(f, 'completed', 'resumed_in_place');
});

test('a legacy Stop recorded against the last same-text input cannot exhaust a replayed resume', async t => {
  const f = await fixture(t, { count: 2 });
  f.patch({ resumeStop: { stepIndex: 7, outcome: 'failed' } });
  const rows = [user(5, f.text, { status: 'REJECTED' }), summary(6), user(7, f.text)];
  f.write(...rows);
  const transcript = core.readAppCompactTranscript({ conversationId, env: f.env });
  assert.equal(core.appCompactStopOutcome(f.read(), transcript, transcript.lastExplicitInput), undefined);
  f.start();
  await assertWaiting(f);
  f.write(...rows, planner(8));
  await assertFinished(f, 'completed', 'resumed_in_place');
});

test('out-of-order native rows prove ownership only after a gap closes or a turn ID matches', async t => {
  const f = await fixture(t);
  const first = user(5, f.text);
  const model = planner(7);
  const read = () => {
    const job = f.read();
    const transcript = core.readAppCompactTranscript({ conversationId: job.conversationId, env: f.env });
    return core.readAppCompactTurn(transcript, transcript.firstExplicitInput);
  };
  f.write(first, model);
  assert.deepEqual(read(), { steps: [], latest: true, continuous: false });
  f.write(first, model, user(6, 'user took over'));
  assert.deepEqual(read(), { steps: [], latest: false, continuous: true });
  f.write(first, model, summary(6));
  assert.deepEqual(read().steps.map(row => row.stepIndex), [6, 7]);
  f.write({ ...first, turn_id: 'first' }, { ...model, turnId: 'foreign' });
  assert.deepEqual(read().steps, []);
  f.write({ ...first, turn_id: 'first' }, { ...model, turnId: 'first' });
  assert.deepEqual(read().steps.map(row => row.stepIndex), [7]);
});

test('marked Stop events require the matching attempt and cannot consume a later delivery', async t => {
  const f = await fixture(t, { legacy: false });
  const job = f.read();
  const owner = core.createAppCompactOwner();
  const key = { conversationId, ticket: job.ticket, owner, env: f.env };
  core.claimAppCompactJob(key);
  assert.equal(core.selectAppCompactExecution({ ...key, executionConversationId: conversationId }).status, 'ok');
  core.updateAppCompactJob({ ...key, update: () => ({
    resumeAttempt: { count: 2, attemptNo: 2, watermark: 6, attempts: [
      { count: 1, attemptNo: 1, watermark: 4 }, { count: 2, attemptNo: 2, watermark: 6 },
    ] },
  }) });
  const first = `【压缩开关 · 自动续跑】 ref=${job.opRef}。attempt=1。请按恢复的内容继续当前任务。`;
  const second = `【压缩开关 · 自动续跑】 ref=${job.opRef}。attempt=2。请按恢复的内容继续当前任务。`;
  f.write(user(5, first), planner(6, { status: 'ERROR' }), user(7, second), planner(9, { status: 'ERROR' }));
  f.stop({ lastUserInput: first });
  f.stop({ lastUserInput: first, inputStepIndex: 7 });
  f.stop({ lastUserInput: second });
  assert.equal(f.read().resumeStops, undefined);
  f.stop({ lastUserInput: first, inputStepIndex: 5 });
  assert.deepEqual(f.read().resumeStops, [{ stepIndex: 5, attemptNo: 1, outcome: 'failed' }]);
  f.write(user(5, first), planner(6, { status: 'ERROR' }), user(7, second), planner(9), summary(8));
  f.stop({ lastUserInput: second, terminationReason: 'USER_CANCELED' });
  assert.deepEqual(f.read().resumeStops, [
    { stepIndex: 5, attemptNo: 1, outcome: 'failed' }, { stepIndex: 7, attemptNo: 2, outcome: 'cancelled' },
  ]);
});

test('pure resume Stops use native boundaries across repeated text and inserted system steps', async t => {
  const f = await fixture(t, { legacy: false });
  f.patch({
    resumeAttempt: { count: 2, watermark: 7, attempts: [
      { count: 1, plain: true, watermark: 4, outcome: 'unknown' },
      { count: 2, plain: true, watermark: 7, outcome: 'unknown' },
    ] },
  });
  const first = user(5, '继续', { turnId: 'first-turn' });
  const failed = planner(6, { status: 'ERROR', turnId: 'first-turn' });
  const second = user(8, '继续', { turnId: 'second-turn' });
  f.write(first, failed, summary(7), second);

  f.stop({ inputStepIndex: 8, turnId: 'first-turn' });
  assert.equal(f.read().resumeStops, undefined);
  f.stop({});
  const activeStop = { stepIndex: 8, turnId: 'second-turn', attemptNo: 2, outcome: 'failed' };
  assert.deepEqual(f.read().resumeStops, [activeStop]);
  f.stop({ inputStepIndex: 5 });
  assert.deepEqual(f.read().resumeStops, [{ stepIndex: 5, turnId: 'first-turn', attemptNo: 1, outcome: 'failed' }, activeStop]);
  f.stop({ inputStepIndex: 5, terminationReason: 'USER_CANCELED' });
  assert.deepEqual(f.read().resumeStops, [{ stepIndex: 5, turnId: 'first-turn', attemptNo: 1, outcome: 'cancelled' }, activeStop]);
  f.start();
  await assertWaiting(f);
  f.write(first, failed, summary(7), second, planner(9, { turnId: 'second-turn' }));
  await assertFinished(f, 'completed', 'resumed_in_place');
});

test('overlapping Unconfirmed receipts can pin a Stop to a turn without inventing an attempt number', async t => {
  const f = await fixture(t, { legacy: false, wake: true });
  f.patch({
    sourceWakeAttempt: { count: 2, watermark: 4, attempts: [
      { count: 1, plain: true, watermark: 4, outcome: 'unknown' },
      { count: 2, plain: true, watermark: 4, outcome: 'unknown' },
    ] },
  });
  f.write(user(5, '继续', { turnId: 'first-turn' }), summary(6), user(7, '继续', { turnId: 'second-turn' }));
  f.stop({});
  assert.equal(f.read().sourceWakeStops, undefined);
  f.stop({ turnId: 'second-turn' });
  assert.deepEqual(f.read().sourceWakeStops, [{ stepIndex: 7, turnId: 'second-turn', outcome: 'failed' }]);
});

test('an unrelated user input interrupts the pure resume replay', async t => {
  const f = await fixture(t, { legacy: false });
  f.patch({
    resumeAttempt: { count: 2, watermark: 6, attempts: [
      { count: 1, plain: true, watermark: 4 },
      { count: 2, plain: true, watermark: 6 },
    ] },
  });
  f.write(user(5, '继续', { status: 'REJECTED' }), summary(6), user(7, '继续'), user(8, '暂停当前任务'), planner(9));
  f.start();
  await assertFinished(f, 'cancelled', 'user_intervened');
});

test('a gap before a pure receipt defers both an indexed Stop and a matching planner', async t => {
  const f = await fixture(t, { legacy: false });
  f.patch({ resumeAttempt: { count: 1, plain: true, watermark: 4 } });
  const receipt = user(7, '继续', { turnId: 'resume-turn' });
  const response = planner(8, { turnId: 'resume-turn' });
  f.write(summary(5), receipt, response);
  f.stop({ inputStepIndex: 7 });
  assert.equal(f.read().resumeStops, undefined);
  f.start();
  await assertWaiting(f, 'waiting_for_transcript');
  f.write(summary(5), summary(6), receipt, response);
  await assertFinished(f, 'completed', 'resumed_in_place');
});

test('a dispatched plain resume can cross the checkpoint-to-input gap only once', async t => {
  const f = await fixture(t, { legacy: false });
  const cp = 2456;
  const receipt = 2459;
  const c = user(cp - 1, '/compact');
  const checkpoint = { step_index: cp, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE' };
  const rows = [c, checkpoint, user(receipt, '继续'), planner(receipt + 1, { status: 'RUNNING' }), planner(2461)];
  f.patch({ checkpointStepIndex: cp,
    compactAttempt: { watermark: cp - 2, count: 1, outcome: 'submitted' },
    resumeAttempt: { count: 1, plain: true, watermark: cp, through: 2461, outcome: 'submitted' } });
  const evidence = () => core.appSourceDeliveryEvidence(f.read(), core.readAppCompactTranscript({ conversationId, env: f.env }));
  f.write(...rows);
  assert.deepEqual(evidence().turns.map(turn => turn.input.stepIndex), [receipt]);
  const sent = f.read().resumeAttempt;
  f.patch({ resumeAttempt: { ...sent, outcome: 'not_sent' } });
  assert.equal(evidence().turns.length, 0);
  f.patch({ resumeAttempt: sent, sourceWakeAttempt: { ...sent } });
  assert.equal(evidence().turns.length, 0);
  f.patch({ resumeAttempt: sent, sourceWakeAttempt: null });
  f.write(c, checkpoint, user(cp + 1, 'different task'), ...rows.slice(2));
  assert.equal(evidence().turns.length, 0);
  f.write(...rows);
  f.start();
  await assertFinished(f, 'completed', 'resumed_in_place');
});

test('an original user anchor and its completed tool turn tolerate skipped native tool indexes', async t => {
  const f = await fixture(t);
  const anchor = user(0, 'original user task');
  const rows = [anchor, planner(1, { status: 'RUNNING' }), planner(2, { tool_calls: [{ name: 'example' }] }),
    { step_index: 6, type: 'TOOL_RESULT', source: 'SYSTEM', status: 'DONE' }, planner(8)];
  const native = () => core.readAppCompactTranscript({ conversationId, env: f.env });
  f.write(...rows);
  let transcript = native();
  assert.equal(core.automaticAgyTurnStep(transcript, transcript.lastExplicitInput, 8)?.stepIndex, 8);
  assert.equal(core.appCompactNativeActive(transcript), false);
  assert.equal(core.hasAppNativePrefixThrough(transcript, 8), false);
  const restart = { step_index: 7, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', status: 'DONE',
    content: 'All your background tasks have been stopped due to server restart' };
  f.write(...rows, restart);
  transcript = native();
  assert.equal(core.automaticAgyTurnStep(transcript, transcript.lastExplicitInput, 8), undefined);
  f.write(...rows.slice(0, -1), user(7, 'new task'), planner(8));
  transcript = native();
  assert.equal(core.readAppCompactTurn(transcript, transcript.firstExplicitInput).steps.some(row => row.stepIndex === 8), false);
});
