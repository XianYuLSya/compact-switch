#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as core from '../src/core.mjs';
import {
  appCompactAccess, appCompactStateMatches, readAppCompactHost, withAppCompactLock,
} from '../src/mcp-runtime.mjs';

const pluginRoot = path.resolve(import.meta.dirname, '..');
const pointerSuffix = '.current.json';
const idle = 'RUN_STATE_IDLE';
const cancelling = 'RUN_STATE_CANCELLING';
const cancelled = /^(?:TURN_ABORTED|TASK_ABORTED|USER_CANCELED|USER_CANCELLED|CANCELLED|CANCELED|ABORTED)$/;
const failed = /^(?:TURN_FAILED|TURN_REJECTED|FAILED|REJECTED|ERROR)$/;
const unauthorized = error => [401, 403].includes(error?.statusCode);
const timings = {
  pollMs: 250,
  maxPollMs: 2000,
  unavailablePollMs: 30000,
  quietMs: 500,
  compactWindowMs: 90000,
  resumeBackoffsMs: [2000, 5000, 15000],
};

function hostEnvironment(env, installedRoot) {
  if (core.isManagedSingleTurnCli(env) || !env.ANTIGRAVITY_CSRF_TOKEN?.trim()) return false;
  try {
    core.parseLoopbackLsAddress(env.ANTIGRAVITY_LS_ADDRESS);
    const home = core.resolveHomeDir(env);
    const expectedData = path.resolve(home, '.gemini', 'antigravity', 'sidecar_data', 'compact-switch',
      core.APP_COMPACT_SIDECAR_ID, 'data');
    const data = env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    return path.isAbsolute(data || '') && path.relative(expectedData, path.resolve(data)) === '' &&
      path.relative(path.join(installedRoot, 'sidecars', core.APP_COMPACT_SIDECAR_ID), process.cwd()) === '';
  } catch {
    return false;
  }
}

function observeJob(job, transcript, runState) {
  // A job signed before a transcript existed cannot use pre-arming history.
  const steps = transcript.steps.filter(step => step.stepIndex > job.armedAtStepIndex &&
    (job.armedAtStepIndex >= 0 || step.timestampMs >= job.createdAtMs));
  const inputs = steps.filter(step => step.text !== undefined);
  const compact = job.compactAttempt;
  const slashInputs = compact ? inputs.filter(step => step.stepIndex > compact.firstWatermark && step.text === '/compact') : [];
  const compactInputs = compact?.count === 2
    ? [slashInputs.find(step => step.stepIndex <= compact.watermark), slashInputs.find(step => step.stepIndex > compact.watermark)]
      .filter(Boolean)
    : slashInputs.slice(0, 1);
  const checkpoint = [...steps].reverse().find(step => step.type === 'CHECKPOINT' &&
    step.status === 'DONE' && step.source === 'SYSTEM' &&
    compactInputs.some(input => input.stepIndex < step.stepIndex));
  const delegatedWake = job.createIntent?.wake;
  const wakeAttempt = job.sourceWakeAttempt ?? (delegatedWake && {
    count: 1, firstWatermark: delegatedWake.sentAfter, purpose: 'source_model_unavailable',
  });
  const resumeInputs = [job.resumeAttempt, wakeAttempt].filter(Boolean).flatMap(attempt => {
    const text = core.appCompactResumeText({ opRef: job.opRef, purpose: attempt.purpose });
    return inputs.filter(step => step.stepIndex > attempt.firstWatermark && step.text === text).slice(0, attempt.count);
  }).sort((a, b) => a.stepIndex - b.stepIndex);
  const otherInput = inputs.find(step => !compactInputs.includes(step) && !resumeInputs.includes(step));
  const turns = resumeInputs.map(input => {
    const { steps: later } = core.readAppCompactTurn(transcript, input);
    const sourceWake = wakeAttempt && input.text === core.appCompactResumeText({
      opRef: job.opRef, purpose: 'source_model_unavailable',
    });
    const stopOutcome = core.appCompactStopOutcome(job, transcript, input, sourceWake);
    const planner = later.filter(step => step.type === 'PLANNER_RESPONSE' && step.source === 'MODEL');
    const started = !failed.test(input.status) && planner.some(step => /^(?:DONE|COMPLETED|SUCCESS|OK)$/.test(step.status));
    const aborted = stopOutcome === 'cancelled' || cancelled.test(input.status) ||
      later.some(step => cancelled.test(step.type) || (step.type !== 'CHECKPOINT' && cancelled.test(step.status)));
    const rejected = !started && runState === idle && (stopOutcome === 'failed' ||
      (planner.every(step => failed.test(step.status)) && (failed.test(input.status) || planner.length > 0 ||
        later.some(step => /^(?:TURN_FAILED|TURN_REJECTED)$/.test(step.type)))));
    return { input, sourceWake, started, aborted, rejected };
  });
  const aborted = turns.some(turn => turn.aborted) || steps.some(step => !['CHECKPOINT', 'USER_INPUT'].includes(step.type) &&
    (cancelled.test(step.type) || cancelled.test(step.status)));
  const resumed = turns.filter(turn => !turn.sourceWake);
  const wakes = turns.filter(turn => turn.sourceWake);
  return { checkpoint, otherInput, aborted, resumed, wakes };
}

function compactDeliverySettled(job, transcript) {
  const attempt = job.compactAttempt;
  if (!attempt) return false;
  const inputs = transcript.explicitInputs.filter(step => step.text === '/compact' &&
    step.stepIndex > attempt.firstWatermark &&
    (job.armedAtStepIndex >= 0 || step.timestampMs >= job.createdAtMs));
  const settled = step => /^(?:DONE|COMPLETED|SUCCESS|OK)$/.test(step.status) || failed.test(step.status);
  if (attempt.count > 1 && attempt.deliveryPolicy !== 2 &&
    !inputs.some(step => step.stepIndex <= attempt.watermark && settled(step))) return false;
  const latest = inputs.filter(step => step.stepIndex > attempt.watermark);
  if (latest.length) return latest.length === 1 && settled(latest[0]);
  return attempt.outcome === 'not_sent' || (attempt.deliveryPolicy === 2 && attempt.outcome === 'rejected');
}

async function loadHandover(args) {
  let module;
  try {
    module = await import('../src/app-handover.mjs');
  } catch (err) {
    if (err.code === 'ERR_MODULE_NOT_FOUND' && err.url === new URL('../src/app-handover.mjs', import.meta.url).href) {
      return { status: 'waiting', reason: 'handover_unavailable' };
    }
    throw err;
  }
  return module.resumeInNewConversation(args);
}

/**
 * Start the host worker and return its lifetime controls. Test doubles belong
 * in dependencies, never in an environment flag, tool call, or work order.
 */
export function startAppAutoCompactWorker({ env = process.env, dependencies = {} } = {}) {
  const {
    getConversation = core.getAppCompactConversation,
    readTranscript = core.readAppCompactTranscript,
    sendCompact = core.sendAppCompact,
    sendResume = core.sendAppCompactResume,
    resumeInNewConversation = loadHandover,
    isHost = hostEnvironment,
    timing = timings,
  } = dependencies;
  const access = () => appCompactAccess(core, env, pluginRoot);
  const initialAccess = access();
  if (initialAccess.reason || !isHost(env, initialAccess.installedRoot)) {
    return { started: false, reason: initialAccess.reason || 'missing_host_environment' };
  }

  const directory = core.appCompactDirectory(env);
  const hostFile = path.join(directory, 'host.json');
  const owner = core.createAppCompactOwner();
  const jobs = new Map();
  const active = new Set();
  let closed = false;
  let closeTask;
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

  function patch(key, update) {
    return core.updateAppCompactJob({ ...key, update: typeof update === 'function' ? update : () => update });
  }

  function wait(key, delay, reason, fields = {}) {
    const nextCheckAtMs = Date.now() + delay;
    return patch(key, { nextCheckAtMs, reason, ...fields }).status === 'ok' ? delay : undefined;
  }

  function finish(key, phase, reason) {
    patch(key, { phase, reason, finishedAtMs: Date.now(), nextCheckAtMs: null });
  }

  function stateFor(job) {
    return core.loadSessionState(job.conversationId, env, 'antigravity');
  }

  function canWrite(key) {
    if (closed || access().reason) return false;
    const job = core.readAppCompactJob(key);
    if (!job || job.finishedAtMs !== undefined || job.owner?.instanceId !== owner.instanceId) return false;
    const state = stateFor(job);
    return appCompactStateMatches(state, job) && !state.paused;
  }

  async function send(key, job, kind, watermark, purpose) {
    const previous = job[kind];
    const sentAtMs = Date.now();
    const attempt = {
      count: (previous?.count ?? 0) + 1,
      firstWatermark: previous?.firstWatermark ?? watermark,
      watermark, sentAtMs, outcome: 'unknown',
      deliveryPolicy: 2,
      ...(purpose ? { purpose } : {}),
    };
    const interval = kind === 'compactAttempt' ? timing.compactWindowMs :
      timing.resumeBackoffsMs[Math.min(attempt.count - 1, timing.resumeBackoffsMs.length - 1)];
    attempt.observeUntilMs = sentAtMs + interval;
    if (!canWrite(key)) return timing.pollMs;
    if (patch(key, { [kind]: attempt, quiet: null, nextCheckAtMs: sentAtMs + timing.pollMs }).status !== 'ok') return;

    let result;
    let outcome;
    try {
      const authorizedKey = { ...key, authorizeWrite: () => canWrite(key) };
      result = kind === 'compactAttempt' ? await sendCompact(authorizedKey) : await sendResume({ ...authorizedKey, purpose });
      if (result?.status === 'write_unauthorized') {
        return wait(key, timing.unavailablePollMs, 'write_unauthorized', { [kind]: { ...attempt, outcome: 'not_sent' } });
      }
      if (result?.status !== 'ok') return;
      outcome = 'submitted';
    } catch (err) {
      const delivery = core.appRpcDelivery(err);
      if (delivery.reason === 'permission_denied') {
        return wait(key, timing.unavailablePollMs, 'permission_denied', {
          [kind]: { ...attempt, outcome: 'rejected' }, permissionDeniedBy: owner.instanceId,
        });
      }
      if (err.statusCode === 404) return wait(key, timing.unavailablePollMs, 'waiting_for_host');
      outcome = delivery.outcome;
    }
    return wait(key, timing.pollMs, null, { [kind]: { ...attempt, outcome } });
  }

  function quietEnough(key, job, transcript, label, reason = null) {
    const now = Date.now();
    const last = job.quiet;
    if (last?.instanceId === owner.instanceId && last.stepIndex === transcript.lastStepIndex && last.label === label) {
      return now - last.atMs >= timing.quietMs;
    }
    wait(key, timing.quietMs, reason, {
      quiet: { stepIndex: transcript.lastStepIndex, atMs: now, label, instanceId: owner.instanceId },
    });
    return false;
  }

  function reconcileResumeAttempt(attempt, turns) {
    const currentTurns = turns.filter(turn => turn.input.stepIndex > attempt.watermark);
    // Older journals might have retried an ambiguous write. The latest RPC
    // outcome cannot clear those writes or substitute for their native turns.
    const unaccounted = attempt.deliveryPolicy !== 2 && attempt.count > 1 && turns.length !== attempt.count;
    if (unaccounted || turns.some(turn => !turn.rejected)) return { currentTurns };
    if (currentTurns.length === 1) return { currentTurns, failure: 'turn_failed' };
    const notDelivered = attempt.outcome === 'not_sent' ||
      (attempt.deliveryPolicy === 2 && attempt.outcome === 'rejected');
    if (currentTurns.length === 0 && notDelivered) return { currentTurns, failure: 'not_delivered' };
    return { currentTurns };
  }

  function retryOrReconcile(key, job, kind, turns, transcript, idleDelay) {
    const wake = kind === 'sourceWakeAttempt';
    const purpose = wake ? 'source_model_unavailable' : 'resume';
    const delegated = wake && job.createIntent?.wake;
    const attempt = job[kind] ?? (delegated && {
      count: 1, firstWatermark: delegated.sentAfter, watermark: delegated.sentAfter,
    });
    if (!attempt) return send(key, job, kind, transcript.lastStepIndex, purpose);

    const { currentTurns, failure } = reconcileResumeAttempt(attempt, turns);
    const remaining = (attempt.observeUntilMs ?? 0) - Date.now();
    const pending = remaining > 0;
    if (failure) {
      const missing = failure === 'not_delivered';
      const reason = wake ? (missing ? 'source_wake_not_delivered' : 'source_wake_turn_failed')
        : (missing ? 'waiting_for_resume_input' : 'waiting_for_new_turn');
      if (pending) return wait(key, wake ? remaining : idleDelay, reason, { quiet: null });
      if (!quietEnough(key, job, transcript, `${purpose}:${failure}`, wake ? reason : null)) return timing.quietMs;
      if (wake || (missing && attempt.count <= timing.resumeBackoffsMs.length)) {
        // Preserve the delegated write's earlier position when taking it over.
        const journal = delegated && !job[kind] ? { ...job, [kind]: attempt } : job;
        return send(key, journal, kind, transcript.lastStepIndex, purpose);
      }
      if (patch(key, {
        phase: 'handover', quiet: null,
        resumeExhausted: {
          stepIndex: transcript.lastStepIndex, observedAtMs: Date.now(),
          basis: turns.length ? 'turn_failed' : 'not_delivered',
          ...(turns.length ? { inputStepIndexes: turns.map(turn => turn.input.stepIndex) } : {}),
        },
      }).status !== 'ok') return;
      return timing.pollMs;
    }
    // An idle read and a quiet transcript are not acknowledgments. Keep the
    // work order and reconcile late host evidence without issuing another write.
    const reason = currentTurns.length
      ? (pending ? 'waiting_for_new_turn' : 'resume_turn_unresolved')
      : (pending ? 'resume_delivery_unconfirmed' : 'resume_delivery_unresolved');
    return wait(key, pending ? idleDelay : timing.unavailablePollMs, reason, { quiet: null });
  }

  function coversJob(job, transcript) {
    return transcript.complete && transcript.lastStepIndex >= Math.max(job.armedAtStepIndex,
      job.compactAttempt?.watermark ?? -1, job.resumeAttempt?.watermark ?? -1,
      job.sourceWakeAttempt?.watermark ?? job.createIntent?.wake?.sentAfter ?? -1, job.checkpointStepIndex ?? -1);
  }

  function finishIfStateChanged(key, job) {
    const state = stateFor(job);
    if (appCompactStateMatches(state, job) && !state.paused) return false;
    finish(key, 'cancelled', state.paused ? 'paused' : 'recovery_state_changed');
    return true;
  }

  async function step(conversationId, idleDelay) {
    let current;
    try {
      current = core.readAppCompactJob({ conversationId, env });
    } catch {
      return;
    }
    if (!current || current.finishedAtMs !== undefined || closed) return;
    const key = { conversationId, ticket: current.ticket, owner, env };
    const own = current.owner?.instanceId === owner.instanceId;
    const accepted = own && current.acceptedInstanceId === owner.instanceId;
    const markUnclaimed = (reason) => {
      if (closed) return;
      if (accepted) {
        if (finishIfStateChanged(key, current)) return;
        const transcript = readTranscript({ conversationId, env });
        if (coversJob(current, transcript)) {
          const { otherInput, aborted } = observeJob(current, transcript);
          if (otherInput || aborted) {
            finish(key, 'cancelled', otherInput ? 'user_intervened' : 'turn_aborted');
            return;
          }
        }
      }
      if (own || !current.owner) {
        wait(own ? key : { ...key, owner: undefined }, timing.unavailablePollMs, reason, { quiet: null });
      }
      return timing.unavailablePollMs;
    };
    const accessNow = access();
    if (accessNow.reason) return markUnclaimed(accessNow.reason);
    if (current.permissionDeniedBy === owner.instanceId) return markUnclaimed('permission_denied');

    let conversation;
    try {
      conversation = await getConversation({ conversationId, env });
    } catch (err) {
      // A different window's LS is neither a failure nor an owner. A ticket
      // already owned here remains scheduled if the owning host cannot read it.
      if (err.statusCode === 404 && !own) return;
      return markUnclaimed(unauthorized(err) ? 'permission_denied' : 'waiting_for_host');
    }
    if (closed) return;
    if (conversation?.id !== conversationId) return own ? markUnclaimed('waiting_for_host') : undefined;
    const claim = core.claimAppCompactJob(key);
    if (claim.status === 'busy') return timing.unavailablePollMs;
    if (claim.status !== 'ok') return;
    let job = claim.job;
    if (finishIfStateChanged(key, job)) return;
    if (conversation.annotations?.archived === true) {
      finish(key, 'cancelled', 'source_archived');
      return;
    }
    const runState = conversation.state?.runState;
    if (runState === cancelling) {
      finish(key, 'cancelled', 'turn_aborted');
      return;
    }
    const transcript = readTranscript({ conversationId, env });
    const observed = observeJob(job, transcript, runState);
    const canObserve = coversJob(job, transcript);
    if (canObserve && (observed.otherInput || observed.aborted)) {
      finish(key, 'cancelled', observed.otherInput ? 'user_intervened' : 'turn_aborted');
      return;
    }
    if (canObserve && observed.resumed.some(turn => turn.started)) {
      finish(key, 'completed', 'resumed_in_place');
      return;
    }
    if (canObserve && observed.wakes.some(turn => turn.started)) {
      return wait(key, timing.unavailablePollMs, 'source_model_unavailable', {
        phase: 'source_wake', sourceWakeObserved: true,
      });
    }
    if (job.acceptedInstanceId !== owner.instanceId) {
      const r = patch(key, {
        acceptedAtMs: Date.now(), acceptedInstanceId: owner.instanceId, reason: null,
        phase: job.phase === 'pending' ? 'waiting' : job.phase,
      });
      if (r.status !== 'ok') return;
      job = r.job;
    }

    if (job.phase === 'source_wake' && job.sourceWakeObserved) {
      return wait(key, timing.unavailablePollMs, 'source_model_unavailable');
    }
    if (!canObserve || runState !== idle) {
      const reason = !canObserve ? 'waiting_for_transcript' : (observed.resumed.length || observed.wakes.length)
        ? 'waiting_for_new_turn' : 'waiting_for_idle';
      return wait(key, idleDelay, reason, { quiet: null });
    }

    const { checkpoint } = observed;
    if (checkpoint && !job.createIntent && !job.resumeAttempt && ['waiting', 'compact', 'handover'].includes(job.phase)) {
      if (!compactDeliverySettled(job, transcript)) {
        return wait(key, timing.unavailablePollMs, 'compact_delivery_unresolved', { quiet: null });
      }
      const r = patch(key, { phase: 'resume', checkpointStepIndex: checkpoint.stepIndex, quiet: null });
      if (r.status !== 'ok') return;
      job = r.job;
    }
    if (job.phase === 'waiting') {
      const final = transcript.steps.find(step => step.stepIndex === transcript.terminalStepIndex);
      if (!final || final.stepIndex <= job.armedAtStepIndex ||
        (job.armedAtStepIndex < 0 && final.timestampMs < job.createdAtMs) ||
        transcript.steps.some(step => step.stepIndex > final.stepIndex && step.type === 'PLANNER_RESPONSE')) {
        return wait(key, idleDelay, 'waiting_for_final_response');
      }
      if (patch(key, { phase: 'compact' }).status !== 'ok') return;
      return send(key, job, 'compactAttempt', transcript.lastStepIndex);
    }
    if (job.phase === 'compact') {
      const attempt = job.compactAttempt;
      if (!attempt) return send(key, job, 'compactAttempt', transcript.lastStepIndex);
      if (Date.now() < attempt.observeUntilMs) return wait(key, idleDelay, 'waiting_for_checkpoint', { quiet: null });
      if (!compactDeliverySettled(job, transcript)) {
        return wait(key, timing.unavailablePollMs, 'compact_delivery_unresolved', { quiet: null });
      }
      if (!quietEnough(key, job, transcript, 'compact')) return timing.quietMs;
      if (attempt.count < 2) return send(key, job, 'compactAttempt', transcript.lastStepIndex);
      if (patch(key, { phase: 'handover', quiet: null }).status !== 'ok') return;
      // Check both original-conversation signals afresh before the fallback.
      return timing.pollMs;
    }
    if (job.phase === 'resume') return retryOrReconcile(key, job, 'resumeAttempt', observed.resumed, transcript, idleDelay);
    if (job.phase === 'source_wake') {
      // A rejected source turn cannot authorize a wake if a late copy is now
      // present or has lost its terminal evidence.
      if (job.resumeAttempt && !resumeProofStillApplies(job, observed.resumed)) {
        const reason = observed.resumed.length ? 'resume_turn_unresolved' : 'resume_delivery_unresolved';
        return wait(key, timing.unavailablePollMs, reason, { quiet: null });
      }
      return retryOrReconcile(key, job, 'sourceWakeAttempt', observed.wakes, transcript, idleDelay);
    }
    if (job.phase === 'handover' && canWrite(key)) {
      const intent = job.createIntent;
      if (!job.resumeAttempt && !job.newConversationId && !intent?.responseId && intent?.stage !== 'submitted' &&
        !compactDeliverySettled(job, transcript)) {
        return wait(key, timing.unavailablePollMs, 'compact_delivery_unresolved', { quiet: null });
      }
      if (job.resumeAttempt && !resumeProofStillApplies(job, observed.resumed)) {
        // Legacy proofs based on elapsed time need a fresh positive decision.
        if (!job.createIntent) return retryOrReconcile(key, job, 'resumeAttempt', observed.resumed, transcript, idleDelay);
        const reason = observed.resumed.length ? 'resume_turn_unresolved' : 'resume_delivery_unresolved';
        return wait(key, timing.unavailablePollMs, reason, { quiet: null });
      }
      try {
        const result = await resumeInNewConversation({
          conversationId, ticket: job.ticket, state: job.state,
          evidence: { owner, transcript, conversation, authorizeWrite: () => canWrite(key) }, env,
        });
        if (result.status === 'superseded') {
          finish(key, 'cancelled', result.reason === 'source_cancelled' ? 'turn_aborted' : 'user_intervened');
          return;
        }
        if (result.status === 'completed') {
          finish(key, 'completed', result.newConversationId ? 'resumed_in_new_conversation' : 'resumed_in_place');
          return;
        }
        if (result.reason === 'source_model_unavailable' || (job.createIntent?.wake && result.reason === 'source_wake_pending')) {
          return wait(key, timing.pollMs, result.reason, { phase: 'source_wake' });
        }
        if (result.reason === 'permission_denied') {
          return wait(key, timing.unavailablePollMs, result.reason, { permissionDeniedBy: owner.instanceId });
        }
        if (['source_checkpoint_observed', 'source_wake_pending', 'source_resume_unconfirmed'].includes(result.reason)) {
          return wait(key, idleDelay, result.reason);
        }
        // A collaborator may return diagnostic text. Persist only a short code.
        const reason = /^[a-z_]{1,60}$/.test(result.reason || '') ? result.reason : 'waiting_for_handover';
        return wait(key, timing.unavailablePollMs, reason);
      } catch (err) {
        return wait(key, timing.unavailablePollMs, unauthorized(err) ? 'permission_denied' : 'waiting_for_handover',
          unauthorized(err) ? { permissionDeniedBy: owner.instanceId } : {});
      }
    }
  }

  function resumeProofStillApplies(job, turns) {
    const proof = job.resumeExhausted;
    const { failure } = reconcileResumeAttempt(job.resumeAttempt, turns);
    if (!failure) return false;
    if (!turns.length) return proof?.basis === 'not_delivered';
    return proof?.basis === 'turn_failed' && turns.length === proof.inputStepIndexes?.length &&
      turns.every((turn, index) => turn.input.stepIndex === proof.inputStepIndexes[index]);
  }

  function wake(conversationId) {
    if (closed) return;
    let entry = jobs.get(conversationId);
    if (!entry) {
      entry = { delay: timing.pollMs };
      jobs.set(conversationId, entry);
    }
    if (entry.running) {
      entry.wake = true;
      return;
    }
    const schedule = delay => {
      clearTimeout(entry.timer);
      entry.timer = setTimeout(run, delay);
    };
    const run = () => {
      if (closed) return;
      entry.running = true;
      const task = step(conversationId, entry.delay).catch(() => timing.unavailablePollMs)
        .then(delay => {
          entry.running = false;
          entry.delay = Math.min(timing.maxPollMs, entry.delay * 2);
          if (closed) return;
          if (entry.wake) {
            entry.wake = false;
            entry.delay = timing.pollMs;
            schedule(0);
          } else if (delay !== undefined) {
            schedule(delay);
          } else {
            jobs.delete(conversationId);
          }
        }).finally(() => active.delete(task));
      active.add(task);
    };
    schedule(0);
  }

  function onPointer(name) {
    if (!name.endsWith(pointerSuffix)) return;
    const id = name.slice(0, -pointerSuffix.length);
    if (!core.isSafeConversationId(id)) return;
    try {
      const job = core.readAppCompactJob({ conversationId: id, env });
      if (job && job.finishedAtMs === undefined) wake(id);
    } catch {
      // Invalid pointers do not schedule work.
    }
  }

  function scan() {
    for (const file of fs.readdirSync(directory)) onPointer(file);
  }

  const watcher = fs.watch(directory, (_event, filename) => {
    if (filename) onPointer(filename);
    else scan();
  });
  const host = {
    version: 1, support: 'observed', basis: 'host_handshake',
    observedAt: new Date().toISOString(), ...owner,
  };
  try {
    withAppCompactLock(directory, 'host', () => core.writeJsonAtomically(hostFile, host));
    scan();
  } catch (err) {
    watcher.close();
    throw err;
  }

  function close() {
    if (closeTask) return closeTask;
    closed = true;
    watcher.close();
    for (const entry of jobs.values()) clearTimeout(entry.timer);
    jobs.clear();
    withAppCompactLock(directory, 'host', () => {
      if (readAppCompactHost(directory)?.instanceId === owner.instanceId) {
        core.writeJsonAtomically(hostFile, { ...host, instanceId: null, pid: null });
      }
    });
    closeTask = Promise.allSettled([...active]);
    return closeTask;
  }

  return { started: true, owner, close, watcher };
}

if (process.argv[1] && path.relative(fileURLToPath(import.meta.url), path.resolve(process.argv[1])) === '') {
  try {
    const worker = startAppAutoCompactWorker();
    if (worker.started) {
      const stop = () => { void worker.close(); };
      process.once('SIGTERM', stop);
      process.once('SIGINT', stop);
      worker.watcher.once('error', () => {
        process.exitCode = 1;
        stop();
      });
    }
  } catch {
    process.exitCode = 1;
  }
}
