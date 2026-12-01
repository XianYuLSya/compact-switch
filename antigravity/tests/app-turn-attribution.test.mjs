import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { installAntigravityAppPlugin } from '../install.mjs';
import * as core from '../src/core.mjs';

const conversationId = 'source';
const timing = {
  pollMs: 8, maxPollMs: 20, unavailablePollMs: 30, quietMs: 8,
  compactWindowMs: 100, resumeBackoffsMs: [40, 50, 60],
};
const user = (step_index, content, fields = {}) =>
  ({ step_index, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content, ...fields });
const planner = (step_index, fields = {}) =>
  ({ step_index, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', ...fields });

async function until(check) {
  const deadline = Date.now() + 2000;
  while (!check() && Date.now() < deadline) await sleep(10);
  assert.ok(check());
}

async function fixture(t, { wake = false, count = 1 } = {}) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-turn-attribution-'));
  let worker;
  t.after(async () => {
    await worker?.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });
  const env = { HOME: homeDir, USERPROFILE: homeDir };
  const { targetRoot } = installAntigravityAppPlugin({ homeDir, nodeExec: process.execPath });
  const { startAppAutoCompactWorker } = await import(pathToFileURL(path.join(targetRoot, 'bin/app-auto-compact.mjs')).href);
  const key = { conversationId, env };
  const state = core.loadSessionState(conversationId, env, 'antigravity');
  const createdAtMs = Date.now();
  state.keep = 'synthetic recovery payload';
  state.keepUpdatedAt = new Date(createdAtMs).toISOString();
  state.pendingCompact = { cardAction: 'app_auto_compact', createdAtMs, armedAtStepIndex: 4 };
  core.saveSessionState(conversationId, state, env, 'antigravity');
  const job = core.issueAppCompactJob({ ...key, state, transcript: { lastStepIndex: 4 }, nowMs: createdAtMs });
  const purpose = wake ? 'source_model_unavailable' : 'resume';
  const phase = wake ? 'source_wake' : 'resume';
  const patch = fields => core.updateAppCompactJob({ ...key, ticket: job.ticket, update: () => fields });
  patch({
    phase,
    [wake ? 'sourceWakeAttempt' : 'resumeAttempt']: {
      count, firstWatermark: 4, watermark: count === 1 ? 4 : 6, purpose,
      deliveryPolicy: 1, sentAtMs: createdAtMs, observeUntilMs: createdAtMs, outcome: 'submitted',
    },
  });

  const transcriptPath = path.join(homeDir, '.gemini', 'antigravity', 'brain', conversationId,
    '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  const write = (...rows) => fs.writeFileSync(transcriptPath,
    rows.map(row => JSON.stringify(row) + '\n').join(''), 'utf8');
  const text = core.appCompactResumeText({ opRef: job.opRef, purpose });
  const stop = fields => core.evaluateHookPayload({
    hookEventName: 'Stop', conversationId, transcriptPath, fullyIdle: true,
    lastUserInput: text, terminationReason: 'ERROR', ...fields,
  }, env);
  const read = () => core.readAppCompactJob(key);
  let handovers = 0;
  const start = () => {
    worker = startAppAutoCompactWorker({ env, dependencies: {
      isHost: () => true, timing,
      getConversation: async () => ({ id: conversationId, state: { runState: 'RUN_STATE_IDLE' } }),
      resumeInNewConversation: async () => {
        handovers++;
        return { status: 'completed', newConversationId: 'unexpected' };
      },
    } });
    assert.equal(worker.started, true);
  };
  return { env, write, text, stop, read, start, patch, handovers: () => handovers };
}

test('a system input between the resume and a planner response cuts off the resume turn', async t => {
  const f = await fixture(t);
  f.write(user(5, f.text), user(6, 'unrelated native input', { source: 'SYSTEM_SDK' }), planner(7));
  f.start();
  await until(() => f.read().reason === 'resume_turn_unresolved' || f.read().finishedAtMs !== undefined);
  assert.equal(f.read().reason, 'resume_turn_unresolved');
  assert.equal(f.handovers(), 0);
});

test('a delayed Stop with repeated text leaves the later resume unresolved until evidence arrives', async t => {
  const f = await fixture(t, { count: 2 });
  const first = user(5, f.text);
  const failed = planner(6, { status: 'ERROR' });
  const second = user(7, f.text);
  f.write(first, failed, second);
  f.stop({});
  f.start();
  await until(() => f.read().reason === 'resume_turn_unresolved' || f.read().finishedAtMs !== undefined);
  assert.equal(f.read().reason, 'resume_turn_unresolved');
  assert.equal(f.handovers(), 0);
  f.write(first, failed, second, planner(8));
  await until(() => f.read().reason === 'resumed_in_place');
  assert.equal(f.handovers(), 0);
});

test('a wake stays unconfirmed across a non-summary input but can start past a summary', async t => {
  const f = await fixture(t, { wake: true });
  const wake = user(5, f.text);
  f.write(wake, user(6, '', { source: 'SYSTEM_SDK' }), planner(7));
  f.start();
  await until(() => f.read().reason === 'resume_turn_unresolved' || f.read().sourceWakeObserved);
  assert.equal(f.read().reason, 'resume_turn_unresolved');
  f.write(wake, user(6, '<CONTEXT_SUMMARY>synthetic summary</CONTEXT_SUMMARY>', { source: 'SYSTEM' }), planner(7));
  await until(() => f.read().sourceWakeObserved);
  assert.equal(f.read().reason, 'source_model_unavailable');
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
  f.write(first, second, delayed);
  f.start();
  await until(() => f.read().reason === 'resume_turn_unresolved' || f.read().finishedAtMs !== undefined);
  assert.equal(f.read().reason, 'resume_turn_unresolved');
  f.write(first, second, delayed, planner(9, { turn_id: 'new-turn' }));
  await until(() => f.read().reason === 'resumed_in_place');
});

test('a legacy Stop recorded against the last same-text input cannot exhaust a replayed resume', async t => {
  const f = await fixture(t, { count: 2 });
  f.patch({ resumeStop: { stepIndex: 7, outcome: 'failed' } });
  f.write(user(5, f.text, { status: 'REJECTED' }), user(7, f.text));
  f.start();
  await until(() => f.read().reason === 'resume_turn_unresolved' || f.read().finishedAtMs !== undefined);
  assert.equal(f.read().reason, 'resume_turn_unresolved');
  assert.equal(f.handovers(), 0);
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
  f.write(first, model, user(6, '<CONTEXT_SUMMARY>compacted</CONTEXT_SUMMARY>', { source: 'SYSTEM' }));
  assert.deepEqual(read().steps.map(row => row.stepIndex), [6, 7]);
  f.write({ ...first, turn_id: 'first' }, { ...model, turnId: 'foreign' });
  assert.deepEqual(read().steps, []);
  f.write({ ...first, turn_id: 'first' }, { ...model, turnId: 'first' });
  assert.deepEqual(read().steps.map(row => row.stepIndex), [7]);
});

test('marked Stop events require the matching attempt and cannot consume a later delivery', async t => {
  const f = await fixture(t, { count: 2 });
  const job = f.read();
  const owner = core.createAppCompactOwner();
  const key = { conversationId, ticket: job.ticket, owner, env: f.env };
  core.claimAppCompactJob(key);
  assert.equal(core.selectAppCompactExecution({ ...key, executionConversationId: conversationId }).status, 'ok');
  core.updateAppCompactJob({ ...key, update: () => ({
    resumeAttempt: { count: 2, watermark: 6, attempts: [{ count: 1, watermark: 4 }, { count: 2, watermark: 6 }] },
  }) });
  const first = core.appCompactResumeText({ opRef: job.opRef, attemptNo: 1 });
  const second = core.appCompactResumeText({ opRef: job.opRef, attemptNo: 2 });
  f.write(user(5, first), planner(6, { status: 'ERROR' }), user(7, second), planner(9, { status: 'ERROR' }));
  f.stop({ lastUserInput: first });
  f.stop({ lastUserInput: first, inputStepIndex: 7 });
  f.stop({ lastUserInput: second });
  assert.equal(f.read().resumeStops, undefined);
  f.stop({ lastUserInput: first, inputStepIndex: 5 });
  assert.deepEqual(f.read().resumeStops, [{ stepIndex: 5, attemptNo: 1, outcome: 'failed' }]);
  f.write(user(5, first), planner(6, { status: 'ERROR' }), user(7, second), planner(9),
    user(8, '<CONTEXT_SUMMARY>compacted</CONTEXT_SUMMARY>', { source: 'SYSTEM' }));
  f.stop({ lastUserInput: second, terminationReason: 'USER_CANCELED' });
  assert.deepEqual(f.read().resumeStops, [
    { stepIndex: 5, attemptNo: 1, outcome: 'failed' }, { stepIndex: 7, attemptNo: 2, outcome: 'cancelled' },
  ]);
});
