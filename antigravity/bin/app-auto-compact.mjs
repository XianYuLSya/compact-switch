#!/usr/bin/env node
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as core from '../src/core.mjs';
import {
  appRuntimeDigest, appCompactAccess, appCompactStateMatches, readAppCompactHost, withAppCompactLock,
} from '../src/mcp-runtime.mjs';

const pluginRoot = path.resolve(import.meta.dirname, '..');
const loadedDigest = appRuntimeDigest(pluginRoot);
const pointerSuffix = '.current.json';
const idle = 'RUN_STATE_IDLE';
const cancelled = /^(?:RUN_STATE_CANCEL(?:LING|LED|ED)|TURN_ABORTED|TASK_ABORTED|USER_CANCEL(?:LED|ED)|CANCEL(?:LED|ED)|ABORTED)$/;
const failed = /^(?:TURN_FAILED|TURN_REJECTED|FAILED|REJECTED|ERROR)$/;
const modelDone = /^(?:DONE|COMPLETED|SUCCESS|OK)$/;
const modelStarted = /^(?:RUNNING|IN_PROGRESS|STARTED|DONE|COMPLETED|SUCCESS|OK)$/;
const rejectedInput = step => step.isTurnInput && /^(?:REJECTED|CANCELLED|CANCELED)$/.test(step.status);
const unauthorized = error => [401, 403].includes(error?.statusCode);
const minute = 60000;
const timings = {
  nowMs: Date.now,
  pollMs: 2000,
  scanMs: 5000,
  resumeCheckMs: 1500,
  quietMs: 2 * minute,
  observationGapMs: minute,
  retryMs: [2 * minute, 4 * minute],
  receiptDeadlineMs: 2 * minute,
  pickupDeadlineMs: 6 * minute,
  anomalyBudgetMs: 6 * minute,
  phaseDeadlineMs: 12 * minute,
  ticketDeadlineMs: 45 * minute,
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

function possibleTarget(job) {
  return (job.executionConversationId && job.executionConversationId !== job.conversationId) ||
    job.newConversationId || core.legacyAppTargetMayHaveTask(job);
}

function verifiedTarget(job) {
  return job.newConversationId && (job.createIntent?.mode === 'empty' ||
    job.handoverProgress?.verifiedTargetAtMs !== undefined);
}

function snapshotSignature(transcript) {
  // A low-index step can appear or change without advancing the high watermark.
  return createHash('sha256').update(JSON.stringify(transcript.steps)).digest('hex');
}

function observeSource(job, transcript, env, nowMs) {
  const steps = transcript.steps.filter(step => step.stepIndex > job.armedAtStepIndex &&
    (job.armedAtStepIndex >= 0 || step.timestampMs >= job.createdAtMs));
  const inputs = steps.filter(step => step.isTurnInput && !step.backgroundRestart && !rejectedInput(step));
  const recognized = new Set();
  for (const record of core.appDeliveryAttempts(job.compactAttempt)) {
    if (['not_sent', 'rejected'].includes(record.outcome)) continue;
    const input = inputs.find(step => !recognized.has(step.stepIndex) && step.text === '/compact' &&
      step.stepIndex > record.watermark && (record.through === undefined || step.stepIndex <= record.through));
    if (input) recognized.add(input.stepIndex);
  }
  const checkpoint = core.appCheckpointAfter(job, transcript);
  const inherited = core.readAppInheritedDeliveries({ job, transcript, env, nowMs });
  const delivery = core.appSourceDeliveryEvidence(job, transcript);
  const nativeCancelled = step => !step.backgroundRestart && !rejectedInput(step) &&
    (cancelled.test(step.type) || (!['CHECKPOINT', 'SYSTEM_MESSAGE', 'EPHEMERAL_MESSAGE', 'TOOL_RESULT'].includes(step.type) &&
      cancelled.test(step.status)));
  const turns = delivery.turns.filter(({ input }) =>
    !inherited.steps.has(input.stepIndex) && !inherited.unverified.has(input.stepIndex)).map(({ input, purpose, attemptNo, through }) => {
    recognized.add(input.stepIndex);
    const turn = core.readAppCompactTurn(transcript, input, through);
    const stop = core.appCompactStopOutcome(job, transcript, input, purpose !== 'resume');
    return {
      purpose, input, attemptNo,
      started: !failed.test(input.status) && turn.steps.some(step =>
        step.type === 'PLANNER_RESPONSE' && step.source === 'MODEL' && modelDone.test(step.status)),
      aborted: stop === 'cancelled' || nativeCancelled(input) || turn.steps.some(nativeCancelled),
    };
  });
  const priorSteps = new Set();
  const priorPending = [];
  let priorStarted = false;
  let otherInput;
  for (const input of inputs) {
    if (recognized.has(input.stepIndex) || delivery.unverified.has(input.stepIndex) ||
      inherited.unverified.has(input.stepIndex)) continue;
    if (!inherited.steps.has(input.stepIndex)) {
      if (checkpoint && input.stepIndex > checkpoint.stepIndex && input.source !== 'USER_EXPLICIT') continue;
      otherInput ??= input;
      continue;
    }
    priorSteps.add(input);
    if (failed.test(input.status) || cancelled.test(input.status)) continue;
    const turn = core.readAppCompactTurn(transcript, input);
    // An explicitly identified turn can start after another input is queued.
    const priorTurn = input.turnId ? [...turn.steps, ...transcript.steps.filter(step => step.stepIndex > input.stepIndex &&
      !step.isTurnInput && step.turnId === input.turnId)] : turn.steps;
    for (const step of priorTurn) priorSteps.add(step);
    if (priorTurn.some(step => step.type === 'PLANNER_RESPONSE' && step.source === 'MODEL' &&
      modelStarted.test(step.status))) {
      priorStarted = true;
    } else if (!priorTurn.some(step => cancelled.test(step.type) || cancelled.test(step.status) ||
      (step.source === 'MODEL' && step.type === 'PLANNER_RESPONSE' && failed.test(step.status)))) {
      priorPending.push(input);
    }
  }
  const latest = turns.reduce((last, turn) => !last || turn.input.stepIndex > last.input.stepIndex ? turn : last, undefined);
  const deliveryWatermark = Math.max(job.resumeAttempt?.watermark ?? -1,
    job.sourceWakeAttempt?.watermark ?? core.appHistoricalSourceWake(job)?.watermark ?? -1);
  // A late Stop for an older replay belongs to that turn, including when the
  // latest send has not yet landed or shares the older send's watermark.
  const aborted = latest?.input.text === core.appCompactResumeText() ?
    latest.input.stepIndex > deliveryWatermark && (latest.attemptNo !== undefined || !delivery.missingPlain) && latest.aborted :
    turns.some(turn => turn.aborted) || steps.some(step => !priorSteps.has(step) && nativeCancelled(step));
  const resume = turns.find(turn => turn.started);
  return { checkpoint, otherInput, aborted, priorStarted, priorPending, priorSteps, resume, turns,
    missingPriorPlain: inherited.missingPlain };
}

function observeNaturalRecovery(job, transcript, checkpoint, marker, runState, env) {
  if (job.resumeAttempt || job.sourceWakeAttempt || job.deliveryIssued?.resume ||
      job.deliveryIssued?.source_model_unavailable || possibleTarget(job)) return;
  const after = transcript.steps.filter(row => row.stepIndex > checkpoint.stepIndex);
  if (after.some(row => row.backgroundRestart || row.type === 'CHECKPOINT' ||
      (row.isTurnInput && !row.recoveryBody && !row.truncatedRecovery) ||
      (row.source === 'MODEL' && (failed.test(row.status) || cancelled.test(row.status))))) return;
  const events = after.filter(row => row.type === 'SYSTEM_MESSAGE' && row.source === 'SYSTEM');
  if (!events.length) return;
  const compactInput = transcript.explicitInputs.findLast(row => row.stepIndex < checkpoint.stepIndex);
  const injected = marker?.ticket === job.ticket && (marker.checkpointStepIndex === checkpoint.stepIndex ||
    (compactInput?.text === '/compact' && marker.compactInputStepIndex === compactInput.stepIndex &&
      marker.observedThrough >= compactInput.stepIndex && marker.observedThrough < checkpoint.stepIndex));
  const state = job.state ?? {};
  const saved = [state.keep, state.goal, state.continuePrompt, state.role && core.ROLE_MARK + '\n' + state.role,
    ...(state.docs ?? []), ...(state.constraints ?? []), state.board?.replaceAll('\\', '/')].filter(value => typeof value === 'string' && value.trim());
  const truncated = after.filter(row => row.truncatedRecovery);
  const bodies = !injected && saved.length && truncated.length
    ? core.readAppFullRecoveryBodies({ conversationId: job.conversationId, steps: truncated, env }) : undefined;
  const sdk = after.find(row => {
    const body = row.recoveryBody ?? bodies?.get(row.stepIndex);
    return body && saved.some(value => body.includes(value));
  });
  for (const [i, event] of events.entries()) {
    if (event.status !== 'DONE') continue;
    const through = events[i + 1]?.stepIndex ?? Infinity;
    const turn = core.readAppCompactTurn(transcript, event, through - 1);
    const models = turn.steps.filter(row => row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE');
    if (models.some(row => row.status === 'DONE' && ((injected && (row.stepIndex > marker.observedThrough ||
        row.stepIndex === marker.runningModelStep)) || (sdk && sdk.stepIndex < row.stepIndex)))) {
      return { status: 'resumed', reason: 'resumed_naturally' };
    }
    const last = models.at(-1);
    if (i === events.length - 1 && runState === 'RUN_STATE_RUNNING' && turn.latest &&
        turn.steps.at(-1)?.stepIndex === transcript.lastStepIndex && last &&
        (/^(?:RUNNING|IN_PROGRESS|STARTED)$/.test(last.status) || (last.status === 'DONE' && last.hasToolCalls))) {
      return { status: 'waiting', reason: 'waiting_for_idle', healthy: 'background' };
    }
  }
}

function sourceInterruption(observed) {
  if (observed.otherInput) return 'source_user_input';
  if (observed.aborted) return 'source_cancelled';
  if (observed.priorStarted) return 'prior_source_delivery';
}

function coversSource(job, transcript) {
  const watermark = Math.max(job.armedAtStepIndex, job.compactAttempt?.watermark ?? -1,
    job.resumeAttempt?.watermark ?? -1, job.sourceWakeAttempt?.watermark ?? core.appHistoricalSourceWake(job)?.watermark ?? -1,
    job.checkpointStepIndex ?? -1);
  if (!transcript.complete || transcript.lastStepIndex < watermark) return false;
  const start = job.firstCompactWatermark ?? job.compactAttempt?.firstWatermark ??
    job.compactAttempt?.watermark ?? job.lastCompactRateLimit?.watermark ?? job.armedAtStepIndex;
  const after = transcript.steps.filter(row => row.stepIndex > start);
  if (transcript.steps.filter(row => row.stepIndex > job.armedAtStepIndex).length ===
      transcript.lastStepIndex - job.armedAtStepIndex) return true;
  const wrote = job.compactAttempt || job.resumeAttempt || job.sourceWakeAttempt || job.createIntent || job.lastCompactRateLimit;
  if (wrote && (after.length !== transcript.lastStepIndex - start || start <= job.armedAtStepIndex)) return false;
  const anchor = transcript.explicitInputs.find(row => row.stepIndex === job.sourceInputStepIndex);
  if (!anchor) return false;
  const through = wrote ? start : transcript.lastStepIndex;
  const rows = transcript.steps.filter(row => row.stepIndex > job.armedAtStepIndex && row.stepIndex <= through);
  const turn = core.readAppCompactTurn(transcript, anchor);
  const attributed = new Set(turn.steps);
  return rows.every(row => attributed.has(row)) && turn.steps.some(row => row.stepIndex <= through &&
    row.stepIndex > job.armedAtStepIndex && row.type === 'PLANNER_RESPONSE' && row.source === 'MODEL' &&
    row.status === 'DONE' && !row.hasToolCalls);
}

function boundAutomaticTerminal(job, transcript) {
  if (!job.automaticTurn) return true;
  const input = transcript.lastExplicitInput;
  return Boolean(input && (input.turnId ?? `step:${input.stepIndex}`) === job.automaticTurn &&
    (job.sourceInputStepIndex === undefined || input.stepIndex === job.sourceInputStepIndex) &&
    core.automaticAgyTurnStep(transcript, input, transcript.terminalStepIndex));
}

async function loadHandover(args) {
  const module = await import('../src/app-handover.mjs');
  return module.resumeInNewConversation(args);
}

async function resolveHistoricalTarget(args) {
  const module = await import('../src/app-handover.mjs');
  return module.readAppCompactTargetResolution(args);
}

export function startAppAutoCompactWorker({ env = process.env, dependencies = {} } = {}) {
  const {
    getConversation = core.getAppCompactConversation,
    readTranscript = core.readAppCompactTranscript,
    sendCompact = core.sendAppCompact,
    sendResume = core.sendAppCompactResume,
    resumeInNewConversation = loadHandover,
    readTargetResolution = resolveHistoricalTarget,
    isHost = hostEnvironment,
  } = dependencies;
  const timing = { ...timings, ...dependencies.timing };
  const nowMs = timing.nowMs;
  const access = () => {
    const result = appCompactAccess(core, env, pluginRoot);
    return !result.reason && loadedDigest !== result.runtimeDigest ? { reason: 'executor_upgrade_pending' } : result;
  };
  const initialAccess = access();
  if (initialAccess.reason || !isHost(env, initialAccess.installedRoot)) {
    return { started: false, reason: initialAccess.reason || 'missing_host_environment' };
  }

  const directory = core.appCompactDirectory(env);
  const hostFile = path.join(directory, 'host.json');
  const owner = core.createAppCompactOwner();
  const jobs = new Map();
  const active = new Set();
  const targetChecks = new Map();
  let closed = false;
  let closeTask;
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });

  const stateFor = job => core.loadSessionState(job.conversationId, env, 'antigravity');
  const patch = (key, update) => core.updateAppCompactJob({
    ...key, nowMs: nowMs(), update: typeof update === 'function' ? update : () => update,
  });

  const lifecycle = (job, now) => core.appCompactLifecycleReason(job, now, timing);

  function sourceProgress(job, now, reason, abnormal, healthy) {
    const handover = job.phase === 'handover' && job.handoverProgress;
    const stage = job.phase === 'handover' ? handover?.stage ?? 'creation' : job.phase;
    const previous = job.sourceProgress?.stage === stage ? job.sourceProgress : undefined;
    const startedAtMs = previous?.startedAtMs ?? handover?.startedAtMs ?? job.workStartedAtMs ?? job.createdAtMs;
    const elapsed = previous?.abnormalSinceMs == null ? 0 : Math.max(0, now - previous.abnormalSinceMs);
    const stillAbnormal = abnormal ?? (previous?.abnormalSinceMs != null);
    const abnormalMs = (previous?.abnormalMs ?? 0) + elapsed;
    const reachedBudget = previous?.abnormalSinceMs != null && abnormalMs >= timing.anomalyBudgetMs;
    const sampleGap = now - previous?.sampledAtMs;
    const sampled = healthy !== undefined && previous?.healthy && previous.observedInstanceId === owner.instanceId && !abnormal && sampleGap >= 0 && sampleGap <= timing.observationGapMs
      ? sampleGap : 0;
    const originalSinceMs = previous?.originalSinceMs ?? (healthy === 'original' ? startedAtMs : undefined);
    return {
      stage, startedAtMs, observedInstanceId: owner.instanceId,
      healthy: healthy ?? previous?.healthy, sampledAtMs: healthy !== undefined ? now : previous?.sampledAtMs,
      healthyMs: (job.sourceProgress?.healthyMs ?? 0) + (previous?.healthy === 'original' ? sampled : 0),
      stageHealthyMs: (previous?.stageHealthyMs ?? 0) + (previous?.healthy === 'original' ? sampled : 0),
      originalSinceMs,
      abnormalMs,
      abnormalSinceMs: stillAbnormal ? now : null,
      abnormalReason: abnormal && !reachedBudget ? reason : previous?.abnormalReason,
    };
  }

  function budgetReason(progress, now) {
    if (progress.abnormalMs >= timing.anomalyBudgetMs) return progress.abnormalReason || 'no_progress';
    if (now >= progress.startedAtMs + timing.phaseDeadlineMs + (progress.stageHealthyMs ?? 0)) {
      return progress.abnormalSinceMs != null ? progress.abnormalReason || 'phase_deadline' : 'phase_deadline';
    }
  }

  function terminal(reason, phase = 'failed', now = nowMs()) {
    return { phase, reason, finishedAtMs: now, lastCheckedAtMs: now, nextCheckAtMs: null, quiet: null };
  }

  function finish(key, phase, reason) {
    patch(key, terminal(reason, phase));
  }

  function budgetTerminal(job, reason, now) {
    if (verifiedTarget(job)) return terminal('source_title_unconfirmed', 'completed', now);
    return terminal(reason, reason === 'receipt_expired' ? 'cancelled' : 'failed', now);
  }

  function expire(key) {
    const now = nowMs();
    return core.maintainAppCompactJob({
      ...key, nowMs: now,
      update(job) {
        if (job.finishedAtMs !== undefined) return;
        const progress = sourceProgress(job, now);
        const phaseExpired = (job.workStartedAtMs != null || !job.receiptRequired) && budgetReason(progress, now);
        const reason = lifecycle(job, now) || phaseExpired;
        if (reason) return { ...budgetTerminal(job, reason, now), sourceProgress: progress };
      },
    });
  }

  function wait(key, reason, {
    abnormal = false, resetQuiet = abnormal, fields = {}, unowned = false, pollMs = timing.pollMs, healthy = false,
  } = {}) {
    const now = nowMs();
    const update = job => {
      const progress = sourceProgress(job, now, reason, abnormal, healthy);
      const working = !job.receiptRequired || job.workStartedAtMs != null;
      const end = lifecycle({ ...job, sourceProgress: progress }, now) || (working && budgetReason(progress, now));
      if (end) return { ...fields, ...budgetTerminal(job, end, now), sourceProgress: progress };
      if (healthy && healthy === job.sourceProgress?.healthy && job.sourceProgress.observedInstanceId === owner.instanceId && reason === job.reason &&
          now - job.sourceProgress.sampledAtMs < Math.min(30_000, timing.observationGapMs / 2)) return;
      return {
        ...fields, sourceProgress: progress, reason, lastCheckedAtMs: now,
        ...(resetQuiet && { quiet: null }),
      };
    };
    const r = unowned
      ? core.maintainAppCompactJob({
        ...key, nowMs: now, update: job => {
          if (job.finishedAtMs == null && (!job.owner || core.appCompactOwnerIsCurrent(job.owner, job.claimedAtMs) === false)) return update(job);
        },
      })
      : patch(key, update);
    if (r.status !== 'ok' || r.job.finishedAtMs !== undefined) return;
    const job = r.job;
    const progress = job.sourceProgress;
    const deadline = Math.min(
      job.createdAtMs + timing.ticketDeadlineMs + (progress?.healthyMs ?? 0),
      job.receiptRequired && job.receiptConfirmedAtMs == null ? job.createdAtMs + timing.receiptDeadlineMs : Infinity,
      job.receiptRequired && job.workStartedAtMs == null && job.receiptConfirmedAtMs != null
        ? job.receiptConfirmedAtMs + timing.pickupDeadlineMs : Infinity,
      progress ? progress.startedAtMs + timing.phaseDeadlineMs + (progress.stageHealthyMs ?? 0) : Infinity,
      progress?.originalSinceMs != null ? progress.originalSinceMs + 90 * minute : Infinity,
      progress?.abnormalSinceMs != null ? now + timing.anomalyBudgetMs - progress.abnormalMs : Infinity,
    );
    return Math.max(0, Math.min(pollMs, deadline - now));
  }

  function advance(key, phase, fields = {}) {
    const now = nowMs();
    return patch(key, live => ({
      ...fields, phase, quiet: null, reason: null, lastCheckedAtMs: now,
      sourceProgress: {
        healthyMs: sourceProgress(live, now, undefined, false, false).healthyMs,
        stage: phase === 'handover' ? 'creation' : phase, startedAtMs: now, abnormalMs: 0, abnormalSinceMs: null,
      },
    }));
  }

  function stateChanged(job) {
    const state = stateFor(job);
    if (state.paused) return 'paused';
    if (!appCompactStateMatches(state, job)) return 'recovery_state_changed';
  }

  async function readSource(key, suppliedConversation) {
    let job = core.readAppCompactJob(key);
    if (job?.routingDependencies?.length || job?.observedDeliveries?.length) {
      job = core.refreshAppCompactRoute({ ...key, nowMs: nowMs() });
    }
    if (!job || job.status === 'superseded' || job.finishedAtMs !== undefined || closed) return { status: 'superseded', reason: 'recovery_state_changed' };
    const changed = stateChanged(job);
    if (changed) return { status: 'superseded', reason: changed };
    const denied = access().reason;
    if (denied) return { status: 'waiting', reason: denied };
    const { conversationId } = key;
    let conversation;
    try {
      conversation = suppliedConversation ?? await getConversation({ conversationId, env });
    } catch (err) {
      return { status: 'waiting', reason: unauthorized(err) ? 'permission_denied' : 'waiting_for_host' };
    }
    if (closed) return { status: 'closed' };
    if (conversation?.id !== conversationId) return { status: 'waiting', reason: 'waiting_for_host' };
    if (conversation.annotations?.archived === true) return { status: 'superseded', reason: 'source_archived' };
    const runState = conversation.state?.runState;
    if (cancelled.test(runState)) return { status: 'superseded', reason: 'source_cancelled' };
    const transcript = readTranscript({ conversationId, env });
    if (transcript.conversationId !== conversationId || !transcript.complete || (job.sourceInputStepIndex != null &&
        !transcript.explicitInputs.some(input => input.stepIndex === job.sourceInputStepIndex))) {
      return { status: 'waiting', reason: 'waiting_for_transcript' };
    }
    const observed = observeSource(job, transcript, env, nowMs());
    const checkpoint = observed.checkpoint;
    if (checkpoint && job.checkpointVerifiedAtMs == null) patch(key, {
      checkpointStepIndex: checkpoint.stepIndex, checkpointVerifiedAtMs: nowMs(),
    });
    const superseded = sourceInterruption(observed);
    if (superseded) return { status: 'superseded', reason: superseded };
    const natural = checkpoint && observeNaturalRecovery(job, transcript, checkpoint, stateFor(job).appRecoveryInjection, runState, env);
    if (natural) return natural;
    // A start verifies that attempt. Admission separately accounts for every issued delivery.
    if (transcript.complete && observed.resume && !possibleTarget(job)) {
      const reason = observed.resume.purpose === 'resume' ? 'resumed_in_place' : 'resumed_by_source_wake';
      return { status: 'resumed', reason };
    }
    if (runState === 'RUN_STATE_RUNNING' && ['pending', 'waiting'].includes(job.phase) && !job.compactAttempt &&
        !observed.missingPriorPlain && !observed.priorPending.length && transcript.complete &&
        transcript.lastExplicitInput?.stepIndex === job.sourceInputStepIndex && transcript.lastExplicitInput) {
      const turn = core.readAppCompactTurn(transcript, transcript.lastExplicitInput);
      const last = turn.steps.findLast(row => row.type === 'PLANNER_RESPONSE' && row.source === 'MODEL');
      const tail = transcript.steps.filter(row => row.stepIndex > transcript.lastExplicitInput.stepIndex && !rejectedInput(row));
      const attributed = new Set(turn.steps);
      if (turn.latest && last && tail.every(row => attributed.has(row)) &&
          (/^(?:RUNNING|IN_PROGRESS|STARTED)$/.test(last.status) || last.status === 'DONE' && last.hasToolCalls)) {
        return { status: 'waiting', reason: 'waiting_for_idle', healthy: 'original' };
      }
    }
    if (!coversSource(job, transcript)) return { status: 'waiting', reason: 'waiting_for_transcript' };
    if (runState !== idle || core.appCompactNativeActive(transcript)) {
      return { status: 'waiting', reason: 'waiting_for_idle' };
    }
    return { status: 'ok', job, conversation, transcript, observed, signature: snapshotSignature(transcript) };
  }

  function cancelSource(key, reason) {
    const job = core.readAppCompactJob(key);
    if (job && verifiedTarget(job)) {
      finish(key, 'completed', 'source_title_unconfirmed');
      return;
    }
    finish(key, 'cancelled', ({
      source_user_input: 'user_intervened', source_cancelled: 'turn_aborted',
    })[reason] ?? reason);
  }

  function canWrite(key, signature) {
    if (closed || access().reason) return false;
    const host = readAppCompactHost(directory);
    if (host?.instanceId !== owner.instanceId || host.generation !== owner.generation || host.runtimeDigest !== loadedDigest) return false;
    const job = core.readAppCompactJob(key);
    const now = nowMs();
    if (!job || job.finishedAtMs !== undefined || job.owner?.instanceId !== owner.instanceId ||
      (job.receiptRequired && (job.receiptConfirmedAtMs == null || job.workStartedAtMs == null)) ||
      lifecycle(job, now) || budgetReason(sourceProgress(job, now), now) || stateChanged(job)) return false;
    const transcript = readTranscript({ conversationId: key.conversationId, env });
    return transcript.conversationId === key.conversationId && coversSource(job, transcript) && !core.appCompactNativeActive(transcript) &&
      snapshotSignature(transcript) === signature &&
      (job.phase !== 'compact' || boundAutomaticTerminal(job, transcript));
  }

  function quietStatus(key, job, signature, field = 'quiet') {
    const now = nowMs();
    const last = job[field];
    const continuous = last?.signature === signature && now - last.observedAtMs <= timing.observationGapMs &&
      now >= last.observedAtMs;
    const sinceMs = continuous ? last.sinceMs : now;
    patch(key, { [field]: { signature, sinceMs, observedAtMs: now } });
    return now - sinceMs >= timing.quietMs;
  }

  async function send(key, before, kind, signature) {
    const fresh = await readSource(key);
    if (closed) return;
    if (fresh.status === 'superseded') return cancelSource(key, fresh.reason);
    if (fresh.status === 'resumed') return finish(key, 'completed', fresh.reason);
    if (fresh.status !== 'ok') return wait(key, fresh.reason, { abnormal: !fresh.healthy, healthy: fresh.healthy ?? false });
    if (fresh.signature !== signature || fresh.job.phase !== before.phase ||
        !canWrite(key, signature)) return wait(key, 'waiting_for_idle', { abnormal: true });
    const frozen = core.freezeAppCompactSnapshot({ ...key, authorizeWrite: () => canWrite(key, signature) });
    if (frozen.status !== 'ok') return wait(key, 'write_unauthorized', { abnormal: true });
    let job = frozen.job;
    const purpose = kind === 'sourceWakeAttempt' ? 'source_model_unavailable' : 'resume';
    if (possibleTarget(job)) return wait(key, 'prior_target_unresolved', { abnormal: true });
    if (kind !== 'compactAttempt') {
      const selected = core.selectAppCompactExecution({
        ...key, executionConversationId: key.conversationId, nowMs: nowMs(),
        authorizeWrite: () => canWrite(key, signature),
      });
      if (selected.status !== 'ok') return wait(key, 'write_unauthorized', { abnormal: true });
      job = selected.job;
    }
    const previous = job[kind] ?? (kind === 'sourceWakeAttempt' ? core.appHistoricalSourceWake(job) : undefined);
    const lastAttempt = previous ?? (kind === 'compactAttempt' ? job.lastCompactRateLimit : undefined);
    const count = (lastAttempt?.count ?? 0) + 1;
    const watermark = fresh.transcript.lastStepIndex;
    const sentAtMs = nowMs();
    const attemptNo = kind === 'compactAttempt' ? undefined : count;
    const record = { count, ...(attemptNo === undefined ? {} : { attemptNo, plain: true }),
      sentAtMs, watermark, outcome: 'unknown' };
    const journal = {
      ...record, count, firstWatermark: previous?.firstWatermark ?? previous?.watermark ?? watermark,
      attempts: [...core.appDeliveryAttempts(previous), record],
    };
    if (patch(key, { [kind]: journal, quiet: null, lastCheckedAtMs: sentAtMs,
      ...(kind === 'compactAttempt' && job.firstCompactWatermark == null && { firstCompactWatermark: watermark }),
    }).status !== 'ok') return;

    let outcome;
    let reason;
    let blockedBeforeDispatch = false;
    let compactRateLimited = false;
    try {
      const authorizedKey = { ...key, authorizeWrite: () => canWrite(key, signature) };
      const result = kind === 'compactAttempt'
        ? await sendCompact(authorizedKey)
        : await sendResume({ ...authorizedKey, purpose, attemptNo });
      if (result?.status === 'ok') {
        outcome = 'submitted';
      } else if (result?.status === 'attempt_already_dispatched') {
        outcome = 'unknown';
      } else {
        outcome = 'not_sent';
        reason = 'write_unauthorized';
        blockedBeforeDispatch = true;
      }
    } catch (err) {
      const delivery = core.appRpcDelivery(err);
      outcome = delivery.outcome;
      if (unauthorized(err)) reason = 'permission_denied';
      if (err.statusCode === 404) reason = 'waiting_for_host';
      if (kind === 'compactAttempt' && outcome === 'rejected' &&
          ['permission_denied', 'rate_limited'].includes(delivery.reason)) {
        blockedBeforeDispatch = true;
        reason = delivery.reason;
        compactRateLimited = reason === 'rate_limited';
      }
    }
    const previousMayHaveDispatched = kind === 'compactAttempt' && core.appCompactMayHaveDispatched(previous);
    const delay = wait(key, reason ?? (kind === 'compactAttempt' ? 'waiting_for_checkpoint' : 'waiting_for_resume_input'), {
      abnormal: Boolean(reason),
      fields: blockedBeforeDispatch ? {
        [kind]: compactRateLimited && !previousMayHaveDispatched ? null : previous ?? null,
        ...(compactRateLimited && !previousMayHaveDispatched && { lastCompactRateLimit: { ...record, outcome } }),
        ...(kind === 'compactAttempt' && !previousMayHaveDispatched &&
          !job.createIntent && !job.resumeAttempt && !job.sourceWakeAttempt && { frozenAtMs: undefined }),
      } : { [kind]: { ...journal, outcome, attempts: [...journal.attempts.slice(0, -1), { ...record, outcome }] } },
      pollMs: kind !== 'compactAttempt' && outcome === 'submitted' ? timing.resumeCheckMs : timing.pollMs,
    });
    return delay === undefined ? undefined : { delay, ticket: key.ticket };
  }

  function sourceRetry(key, job, kind, source) {
    const wake = kind === 'sourceWakeAttempt';
    const attempt = job[kind] ?? (wake ? core.appHistoricalSourceWake(job) : undefined);
    if (!attempt) return send(key, job, kind, source.signature);
    const purpose = wake ? 'source_model_unavailable' : 'resume';
    const current = source.observed.turns.find(turn =>
      turn.purpose === purpose && turn.input.stepIndex > (attempt.watermark ?? -1));
    const staticIdle = quietStatus(key, job, source.signature);
    const count = attempt.count ?? 1;
    const sinceSend = nowMs() - (attempt.sentAtMs ?? job.createdAtMs);
    const backoff = count < 3 ? timing.retryMs[count - 1] : timing.quietMs;
    if (!staticIdle || sinceSend < backoff) {
      return wait(key, current ? 'waiting_for_new_turn' : 'waiting_for_resume_input');
    }
    if (count >= 3) return finish(key, 'failed', wake ? 'source_wake_exhausted' : 'source_resume_exhausted');
    return send(key, job, kind, source.signature);
  }

  async function handover(key, source) {
    let signature = source.signature;
    try {
      const result = await resumeInNewConversation({
        conversationId: key.conversationId, ticket: key.ticket, state: source.job.state, env,
        evidence: {
          owner, timing: { ...timing, ticketDeadlineMs: timing.ticketDeadlineMs + (source.job.sourceProgress?.healthyMs ?? 0) }, transcript: source.transcript, conversation: source.conversation,
          authorizeWrite: () => canWrite(key, signature),
          readSource: async () => {
            const fresh = await readSource(key);
            signature = fresh.status === 'ok' ? fresh.signature : undefined;
            return fresh;
          },
        },
      });
      if (result.status === 'superseded') {
        cancelSource(key, result.reason);
        return;
      }
      if (result.status === 'completed') {
        finish(key, 'completed', ['source_title_unconfirmed', 'source_title_changed'].includes(result.reason)
          ? result.reason : result.newConversationId ? 'resumed_in_new_conversation' : 'resumed_in_place');
        return;
      }
      const reason = /^[a-z_]{1,60}$/.test(result.reason || '') ? result.reason : 'waiting_for_handover';
      if (result.status === 'wake' || reason === 'source_model_unavailable' || reason === 'source_wake_pending') {
        const latest = core.readAppCompactJob(key);
        if (latest && !possibleTarget(latest) && advance(key, 'source_wake').status === 'ok') return 0;
      }
      if (result.status === 'exhausted') return finish(key, 'failed', reason);
      return wait(key, reason, { abnormal: result.abnormal === true });
    } catch (err) {
      return wait(key, unauthorized(err) ? 'permission_denied' : 'waiting_for_handover', { abnormal: true });
    }
  }

  async function checkPriorTarget(job) {
    const requested = job.targetCheckRequestedAtMs;
    const previous = targetChecks.get(job.conversationId);
    if (!requested || job.targetExecutionSettledAtMs || previous === requested || access().reason) return;
    targetChecks.set(job.conversationId, requested);
    const resolution = await readTargetResolution({ job, env, getConversation, readTranscript });
    if (closed || resolution.status !== 'settled') return;
    core.markAppCompactTargetSettled({
      conversationId: job.conversationId, ticket: job.ticket, targetId: resolution.newConversationId, env, nowMs: nowMs(),
    });
  }

  async function step(conversationId) {
    let current = core.readAppCompactJob({ conversationId, env });
    if (!current || closed) return;
    const advertised = readAppCompactHost(directory);
    if (!advertised || advertised.instanceId !== owner.instanceId || advertised.generation !== owner.generation ||
        advertised.runtimeDigest !== loadedDigest) return;
    if (current.finishedAtMs !== undefined) {
      // Terminal tickets are inspected once per explicit new request, never by the timer.
      try { await checkPriorTarget(current); } catch { /* keep prior target fenced */ }
      return;
    }
    const key = { conversationId, ticket: current.ticket, owner, env };
    if (!current.sourceProgress?.healthy || current.owner?.instanceId !== owner.instanceId) {
      const expiration = expire(key);
      if (expiration.status !== 'ok' || expiration.job.finishedAtMs !== undefined) return;
      current = expiration.job;
    }

    const own = current.owner?.instanceId === owner.instanceId;
    function unavailableSource(reason) {
      if (own) {
        const changed = stateChanged(current);
        if (changed) return cancelSource(key, changed);
        const transcript = readTranscript({ conversationId, env });
        if (transcript.complete && transcript.conversationId === conversationId) {
          const interrupted = sourceInterruption(observeSource(current, transcript, env, nowMs()));
          if (interrupted) return cancelSource(key, interrupted);
        }
      } else if (current.owner && core.appCompactOwnerIsCurrent(current.owner, current.claimedAtMs) !== false) {
        return timing.pollMs;
      }
      return wait(key, reason, { abnormal: true, unowned: !own });
    }
    const denied = access().reason;
    if (denied) return unavailableSource(denied);
    let conversation;
    try {
      conversation = await getConversation({ conversationId, env });
    } catch (err) {
      return unavailableSource(unauthorized(err) ? 'permission_denied' : 'waiting_for_host');
    }
    if (closed) return;
    if (conversation?.id !== conversationId) return unavailableSource('waiting_for_host');
    if (!current.sourceProgress?.healthy && lifecycle(current, nowMs())) { expire(key); return; }
    const claim = core.claimAppCompactJob({ ...key, nowMs: nowMs() });
    if (claim.status === 'busy') return timing.pollMs;
    if (claim.status !== 'ok') return;
    let job = claim.job;
    const source = await readSource(key, conversation);
    if (closed) return;
    if (source.status === 'superseded') return cancelSource(key, source.reason);
    if (source.status === 'resumed') return finish(key, 'completed', source.reason);
    if ((job.acceptedAtMs === undefined || job.acceptedInstanceId !== owner.instanceId) &&
      (!job.automaticTurn || source.status === 'ok' || source.reason === 'waiting_for_idle' || source.reason === 'waiting_for_transcript')) {
      const acceptedAtMs = job.acceptedInstanceId === owner.instanceId ? job.acceptedAtMs ?? nowMs() : nowMs();
      const r = patch(key, { acceptedAtMs, acceptedInstanceId: owner.instanceId, lastCheckedAtMs: nowMs() });
      if (r.status !== 'ok') return;
      job = r.job;
    }
    if (job.receiptRequired && job.receiptConfirmedAtMs == null) {
      return wait(key, 'waiting_for_receipt');
    }
    if (job.workStartedAtMs == null) {
      const now = nowMs();
      const r = patch(key, live => lifecycle(live, now)
        ? terminal(lifecycle(live, now), 'failed', now)
        : { workStartedAtMs: now, ...(live.phase === 'pending' && { phase: 'waiting' }) });
      if (r.status !== 'ok' || r.job.finishedAtMs !== undefined) return;
      job = r.job;
    }
    const now = nowMs();
    const sampled = sourceProgress(job, now, source.reason, !source.healthy && source.status !== 'ok', source.healthy ?? false);
    const end = lifecycle({ ...job, sourceProgress: sampled }, now) || budgetReason(sampled, now);
    if (end) {
      patch(key, { ...budgetTerminal(job, end, now), sourceProgress: sampled });
      return;
    }
    if (source.status !== 'ok') return wait(key, source.reason, {
      abnormal: !source.healthy, healthy: source.healthy ?? false, fields: job.priorSourceQuiet && { priorSourceQuiet: null },
    });
    if (job.sourceProgress?.healthy) {
      const refreshed = patch(key, { sourceProgress: sampled });
      if (refreshed.status !== 'ok') return;
      job = refreshed.job;
    }
    const { transcript, observed, signature } = source;
    if (observed.missingPriorPlain) return wait(key, 'waiting_for_resume_input', { abnormal: true });
    if (observed.priorPending.length &&
        !quietStatus(key, job, snapshotSignature({ steps: observed.priorPending }), 'priorSourceQuiet')) {
      return wait(key, 'waiting_for_new_turn');
    }
    if (job.phase === 'waiting') {
      const final = transcript.steps.find(step => step.stepIndex === transcript.terminalStepIndex);
      if (!final || !boundAutomaticTerminal(job, transcript) || final.stepIndex <= job.armedAtStepIndex ||
        (job.armedAtStepIndex < 0 && final.timestampMs < job.createdAtMs) ||
        transcript.steps.some(step => step.stepIndex > final.stepIndex && step.type === 'PLANNER_RESPONSE' &&
          !observed.priorSteps.has(step))) {
        return wait(key, 'waiting_for_final_response', { abnormal: true });
      }
      const r = advance(key, 'compact');
      if (r.status !== 'ok') return;
      job = r.job;
    }
    if (job.phase === 'compact') {
      // Rate limits count toward the existing fallback budget without fencing the snapshot.
      const attempt = job.compactAttempt ?? job.lastCompactRateLimit;
      if (observed.checkpoint) {
        if (advance(key, 'resume', { checkpointStepIndex: observed.checkpoint.stepIndex }).status === 'ok') return 0;
        return;
      }
      if (!attempt) return send(key, job, 'compactAttempt', signature);
      const rejected = ['not_sent', 'rejected'].includes(attempt.outcome) &&
        !transcript.explicitInputs.some(input => input.stepIndex > attempt.watermark && input.text === '/compact');
      if (!rejected || core.appCompactMayHaveDispatched(job.compactAttempt)) {
        quietStatus(key, job, signature);
        return wait(key, 'waiting_for_checkpoint');
      }
      if (!(attempt.count >= 2 && rejected) &&
        (!quietStatus(key, job, signature) || now - attempt.sentAtMs < timing.quietMs)) {
        return wait(key, 'waiting_for_checkpoint');
      }
      if (attempt.count < 2) return send(key, job, 'compactAttempt', signature);
      const phase = job.executionConversationId === conversationId ? 'source_wake' : 'handover';
      if (advance(key, phase).status === 'ok') return 0;
      return;
    }
    if (job.phase === 'resume') return sourceRetry(key, job, 'resumeAttempt', source);
    if (job.phase === 'source_wake') return sourceRetry(key, job, 'sourceWakeAttempt', source);
    if (job.phase === 'handover') {
      // A legacy journal may already have sent work before recording a route.
      if ((job.executionConversationId === conversationId || job.resumeAttempt) && !possibleTarget(job)) {
        const phase = job.sourceWakeAttempt || core.appHistoricalSourceWake(job) ? 'source_wake' : 'resume';
        if (advance(key, phase).status === 'ok') return 0;
        return;
      }
      const frozen = core.freezeAppCompactSnapshot({ ...key, authorizeWrite: () => canWrite(key, signature) });
      if (frozen.status === 'ok') return handover(key, { ...source, job: frozen.job });
      return wait(key, 'write_unauthorized', { abnormal: true });
    }
    return wait(key, 'waiting_for_host', { abnormal: true });
  }

  function wake(conversationId, ticket) {
    if (closed) return;
    let entry = jobs.get(conversationId);
    if (!entry) {
      entry = {};
      jobs.set(conversationId, entry);
    }
    entry.ticket = ticket;
    if (entry.running) {
      entry.wakeTicket = ticket;
      return;
    }
    if (entry.delayedTicket === ticket) return;
    entry.delayedTicket = undefined;
    const schedule = delay => {
      clearTimeout(entry.timer);
      entry.timer = setTimeout(run, delay);
    };
    const run = () => {
      if (closed) return;
      entry.delayedTicket = undefined;
      entry.running = true;
      const task = step(conversationId).catch(err => {
        console.error(`[app-auto-compact] Checking conversation ${conversationId}`, err);
        return timing.pollMs;
      })
        .then(next => {
          entry.running = false;
          if (closed) return;
          const wakeTicket = entry.wakeTicket;
          entry.wakeTicket = undefined;
          const delay = typeof next === 'number' ? next : next?.delay;
          // A send settles with a protected delay for its own ticket. A new ticket can wake immediately.
          if (wakeTicket && wakeTicket !== next?.ticket) {
            schedule(0);
          } else if (delay !== undefined) {
            entry.delayedTicket = next?.ticket;
            schedule(delay);
          } else {
            jobs.delete(conversationId);
          }
        }).finally(() => active.delete(task));
      active.add(task);
    };
    schedule(0);
  }

  function onPointer(name, fromScan = false) {
    if (!name.endsWith(pointerSuffix)) return;
    const id = name.slice(0, -pointerSuffix.length);
    if (!core.isSafeConversationId(id)) return;
    try {
      const job = core.readAppCompactJob({ conversationId: id, env });
      if (fromScan && jobs.get(id)?.ticket === job?.ticket) return;
      if (job && (job.finishedAtMs === undefined || (job.targetCheckRequestedAtMs &&
        !job.targetExecutionSettledAtMs && targetChecks.get(id) !== job.targetCheckRequestedAtMs))) wake(id, job.ticket);
    } catch (err) {
      console.error(`[app-auto-compact] Reading pointer ${name}`, err);
    }
  }

  function scan() {
    for (const file of fs.readdirSync(directory)) onPointer(file, true);
  }

  const rescan = () => {
    try { scan(); } catch (err) { console.error('[app-auto-compact] Scanning work directory', err); }
  };
  const watcher = fs.watch(directory, (_event, filename) => {
    if (filename) onPointer(filename);
    else rescan();
  });
  const host = {
    version: 1, support: 'observed', basis: 'host_handshake',
    observedAt: new Date().toISOString(), pluginVersion: core.PLUGIN_VERSION, runtimeDigest: loadedDigest, ...owner,
  };
  try {
    withAppCompactLock(directory, 'host', () => core.writeJsonAtomically(hostFile, host));
    scan();
  } catch (err) {
    watcher.close();
    throw err;
  }
  const scanTimer = setInterval(rescan, timing.scanMs);

  function close() {
    if (closeTask) return closeTask;
    closed = true;
    watcher.close();
    clearInterval(scanTimer);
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
  } catch (err) {
    console.error('[app-auto-compact] Starting worker', err);
    process.exitCode = 1;
  }
}
