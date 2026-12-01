#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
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
const running = 'RUN_STATE_RUNNING';
const cancelling = 'RUN_STATE_CANCELLING';
const cancelled = /^(?:TURN_ABORTED|TASK_ABORTED|CANCELLED|CANCELED|FAILED|ERROR|ABORTED)$/;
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
  const resumeInput = resumeInputs.at(-1);
  const otherInput = inputs.find(step => !compactInputs.includes(step) && !resumeInputs.includes(step));
  const aborted = steps.some(step => !['CHECKPOINT', 'USER_INPUT'].includes(step.type) &&
    (cancelled.test(step.type) || cancelled.test(step.status)));
  const plannerInput = resumeInputs.find(input => input.status === 'DONE' &&
    (!otherInput || otherInput.stepIndex > input.stepIndex) &&
    steps.some(step => step.stepIndex > input.stepIndex &&
      (!otherInput || step.stepIndex < otherInput.stepIndex) && step.type === 'PLANNER_RESPONSE' &&
      step.source === 'MODEL' && !cancelled.test(step.status)));
  const activeInput = runState === running && !otherInput && resumeInput?.status === 'DONE' &&
    inputs.at(-1) === resumeInput ? resumeInput : undefined;
  const startedInput = plannerInput || activeInput;
  const turnPurpose = startedInput && (wakeAttempt &&
    startedInput.text === core.appCompactResumeText({ opRef: job.opRef, purpose: 'source_model_unavailable' })
    ? 'source_model_unavailable' : 'resume');
  return { checkpoint, resumeInput, turnPurpose, otherInput, aborted };
}

function attemptOutcome(error) {
  // These failures establish that the request did not reach the write RPC.
  if (['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(error?.code)) return 'not_sent';
  if ([400, 422, 429].includes(error?.statusCode)) return 'rejected';
  return 'unknown';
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
  const owner = { pid: process.pid, instanceId: randomUUID() };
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
    if (!job) return false;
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
      result = kind === 'compactAttempt' ? await sendCompact(key) : await sendResume({ ...key, purpose });
      if (result?.status !== 'ok') return;
      outcome = 'submitted';
    } catch (err) {
      if (unauthorized(err)) {
        return wait(key, timing.unavailablePollMs, 'permission_denied', {
          [kind]: { ...attempt, outcome: 'rejected' }, permissionDeniedBy: owner.instanceId,
        });
      }
      if (err.statusCode === 404) return wait(key, timing.unavailablePollMs, 'waiting_for_host');
      outcome = attemptOutcome(err);
    }
    return wait(key, timing.pollMs, null, { [kind]: { ...attempt, outcome } });
  }

  function quietEnough(key, job, transcript, label) {
    const now = Date.now();
    const last = job.quiet;
    if (last?.instanceId === owner.instanceId && last.stepIndex === transcript.lastStepIndex && last.label === label) {
      return now - last.atMs >= timing.quietMs;
    }
    wait(key, timing.quietMs, null, {
      quiet: { stepIndex: transcript.lastStepIndex, atMs: now, label, instanceId: owner.instanceId },
    });
    return false;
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
    const markUnclaimed = (reason) => {
      if (own || !current.owner) {
        wait(own ? key : { ...key, owner: undefined }, timing.unavailablePollMs, reason, { quiet: null });
      }
      return timing.unavailablePollMs;
    };
    const accessNow = access();
    if (accessNow.reason) return markUnclaimed(accessNow.reason);
    if (current.permissionDeniedBy === owner.instanceId) return timing.unavailablePollMs;

    let conversation;
    try {
      conversation = await getConversation({ conversationId, env });
    } catch (err) {
      // A different window's LS is neither a failure nor an owner.
      if (err.statusCode === 404) {
        if (own) return wait(key, timing.unavailablePollMs, 'waiting_for_host', { quiet: null });
        return;
      }
      return markUnclaimed(unauthorized(err) ? 'permission_denied' : 'waiting_for_host');
    }
    if (closed || conversation?.id !== conversationId) return;
    const claim = core.claimAppCompactJob(key);
    if (claim.status === 'busy') return timing.unavailablePollMs;
    if (claim.status !== 'ok') return;
    let job = claim.job;
    const state = stateFor(job);
    if (!appCompactStateMatches(state, job) || state.paused) {
      finish(key, 'cancelled', state.paused ? 'paused' : 'recovery_state_changed');
      return;
    }
    const runState = conversation.state?.runState;
    if (runState === cancelling) {
      finish(key, 'cancelled', 'turn_aborted');
      return;
    }
    const transcript = readTranscript({ conversationId, env });
    const observed = observeJob(job, transcript, runState);
    const canObserve = transcript.complete && transcript.lastStepIndex >= Math.max(job.armedAtStepIndex,
      job.compactAttempt?.watermark ?? -1, job.resumeAttempt?.watermark ?? -1,
      job.sourceWakeAttempt?.watermark ?? -1, job.checkpointStepIndex ?? -1);
    if (canObserve && observed.turnPurpose) {
      if (observed.turnPurpose === 'source_model_unavailable') {
        return wait(key, timing.unavailablePollMs, 'source_model_unavailable', {
          phase: 'source_wake', sourceWakeObserved: true,
        });
      }
      finish(key, 'completed', 'resumed_in_place');
      return;
    }
    if (canObserve && (observed.otherInput || observed.aborted)) {
      finish(key, 'cancelled', observed.otherInput ? 'user_intervened' : 'turn_aborted');
      return;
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
      return wait(key, idleDelay, canObserve ? 'waiting_for_idle' : 'waiting_for_transcript', { quiet: null });
    }

    const { checkpoint } = observed;
    if (checkpoint && !job.createIntent && !job.resumeAttempt && ['waiting', 'compact', 'handover'].includes(job.phase)) {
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
      if (!quietEnough(key, job, transcript, 'compact')) return timing.quietMs;
      if (attempt.count < 2) return send(key, job, 'compactAttempt', transcript.lastStepIndex);
      if (patch(key, { phase: 'handover', quiet: null }).status !== 'ok') return;
      // Check both original-conversation signals afresh before the fallback.
      return timing.pollMs;
    }
    if (job.phase === 'resume' || job.phase === 'source_wake') {
      const kind = job.phase === 'resume' ? 'resumeAttempt' : 'sourceWakeAttempt';
      const attempt = job[kind];
      const purpose = job.phase === 'source_wake' ? 'source_model_unavailable' : 'resume';
      if (!attempt) return send(key, job, kind, transcript.lastStepIndex, purpose);
      if (Date.now() < attempt.observeUntilMs) {
        const reason = observed.resumeInput ? 'waiting_for_new_turn' :
          attempt.outcome === 'unknown' ? 'resume_delivery_unconfirmed' : 'waiting_for_resume_input';
        return wait(key, idleDelay, reason, { quiet: null });
      }
      // An unchanged native transcript and two fresh IDLE reads establish that
      // no turn started. Recheck all copies of this operation reference.
      if (!quietEnough(key, job, transcript, `${purpose}:${observed.resumeInput?.stepIndex ?? -1}`)) return timing.quietMs;
      if (attempt.count <= timing.resumeBackoffsMs.length) {
        return send(key, job, kind, transcript.lastStepIndex, purpose);
      }
      if (job.phase === 'source_wake') return wait(key, timing.unavailablePollMs, 'source_model_unavailable');
      if (patch(key, {
        phase: 'handover', quiet: null,
        resumeExhausted: { stepIndex: transcript.lastStepIndex, observedAtMs: Date.now() },
      }).status !== 'ok') return;
      return timing.pollMs;
    }
    if (job.phase === 'handover' && canWrite(key)) {
      // A late write may appear between the last retry and creation. Confirm
      // the new transcript boundary before giving the handover a fresh proof.
      if (job.resumeExhausted && !job.createIntent?.wake &&
        transcript.lastStepIndex > job.resumeExhausted.stepIndex) {
        if (!quietEnough(key, job, transcript, 'handover')) return timing.quietMs;
        if (patch(key, {
          resumeExhausted: { stepIndex: transcript.lastStepIndex, observedAtMs: Date.now() }, quiet: null,
        }).status !== 'ok') return;
      }
      try {
        const result = await resumeInNewConversation({
          conversationId, ticket: job.ticket, state: job.state, evidence: { owner, transcript, conversation }, env,
        });
        if (result.status === 'superseded') {
          finish(key, 'cancelled', result.reason === 'source_cancelled' ? 'turn_aborted' : 'user_intervened');
          return;
        }
        if (result.status === 'completed') {
          finish(key, 'completed', result.newConversationId ? 'resumed_in_new_conversation' : 'resumed_in_place');
          return;
        }
        if (result.reason === 'source_model_unavailable') {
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
    if (core.isSafeConversationId(id)) wake(id);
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
