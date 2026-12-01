import { createHash } from 'node:crypto';
import {
  appCompactNativeActive as nativeActive,
  appCompactResumeText,
  appCompactStopOutcome,
  appRpcDelivery,
  bindAppHandoverTarget,
  buildAppHandoverPrompt,
  getAppCompactConversation,
  hasAppNativePrefixThrough,
  isSafeConversationId,
  loadSessionState,
  markAppCompactTargetSettled,
  normalizeAppCompactModel as effectiveModel,
  postAppConversationService,
  readAppCompactTranscript,
  readAppCompactTurn,
  recordLegacyAppHandoverTarget,
  runAppCompactJobEffect,
  scannedLegacyAppHandoverTargetId,
  selectAppCompactExecution,
  sendAppHandoverPrompt,
  updateAppCompactJob,
} from './core.mjs';

const HANDOVER_MARK = '（已交接）';
const MODEL_UNAVAILABLE = 'source_model_unavailable';
const IDLE = 'RUN_STATE_IDLE';
const RUNNING = 'RUN_STATE_RUNNING';
const CANCELLING = 'RUN_STATE_CANCELLING';
const INTERRUPTED = /^(?:CANCELLED|CANCELED|ABORTED|TURN_ABORTED|TASK_ABORTED)$/;
const FAILED = /^(?:FAILED|ERROR|REJECTED|TURN_FAILED|TURN_REJECTED)$/;
const MODEL_STARTED = /^(?:DONE|COMPLETED|SUCCESS|OK|RUNNING|IN_PROGRESS)$/;
const MINUTE = 60_000;
const DEFAULT_TIMING = {
  nowMs: Date.now,
  quietMs: 2 * MINUTE,
  observationGapMs: MINUTE,
  retryMs: [2 * MINUTE, 4 * MINUTE],
  phaseDeadlineMs: 12 * MINUTE,
  anomalyBudgetMs: 6 * MINUTE,
  ticketDeadlineMs: 45 * MINUTE,
};

const waiting = reason => ({ status: 'waiting', reason });
const superseded = reason => ({ status: 'superseded', reason });
const completed = (newConversationId, reason) => ({
  status: 'completed', newConversationId, ...(reason ? { reason } : {}),
});
const exhausted = (reason, newConversationId) => ({
  status: 'exhausted', reason, ...(newConversationId ? { newConversationId } : {}),
});
const fenced = status => ['superseded', 'finished'].includes(status) ? superseded(status) : waiting(status);

function rpcReason(error, fallback) {
  if (error.statusCode === 401 || error.statusCode === 403) return 'permission_denied';
  if (error.statusCode === 404) return 'conversation_unavailable';
  return fallback;
}

function projectOf(conversation) {
  const id = conversation?.metadata?.projectId;
  if (id === null || id === '') return null;
  return typeof id === 'string' && id.trim() === id && id ? id : undefined;
}

function titleOf(conversation) {
  const title = conversation.annotations?.title || conversation.state?.summary;
  return typeof title === 'string' && title.trim() ? title : undefined;
}

function reportedModel(conversation) {
  return conversation.metadata?.modelSelector ?? conversation.metadata?.model;
}

function isPlanner(step) {
  return step.type === 'PLANNER_RESPONSE' && step.source === 'MODEL';
}

function launchable(job) {
  return !job.executionConversationId && !job.newConversationId && !job.resumeAttempt && !job.sourceWakeAttempt &&
    !job.deliveryIssued?.resume && !job.deliveryIssued?.[MODEL_UNAVAILABLE];
}

function nativeSnapshot(transcript) {
  return createHash('sha256').update(JSON.stringify([
    transcript.complete, transcript.missing, transcript.lastStepIndex, transcript.steps,
  ])).digest('hex');
}

function denseFromZero(transcript) {
  return transcript.complete && transcript.steps.length === transcript.lastStepIndex + 1 &&
    transcript.steps.every((step, index) => step.stepIndex === index);
}

function reliablyEmpty(transcript) {
  return transcript.steps.length === 0 && (transcript.missing === true || denseFromZero(transcript));
}

function targetTurns(job, transcript, legacy) {
  const byText = new Map();
  if (legacy) byText.set(buildAppHandoverPrompt({ job }).trim(), { count: 0, watermark: -1 });
  else {
    for (const attempt of job.targetAttempt?.attempts ?? []) {
      byText.set(buildAppHandoverPrompt({ job, attemptNo: attempt.count }).trim(), attempt);
    }
  }
  const turns = [];
  let otherInput;
  const inputs = transcript.steps.filter(step => step.isTurnInput);
  for (const input of inputs) {
    const attempt = byText.get(input.text);
    if (!attempt || input.stepIndex <= attempt.watermark ||
        turns.some(turn => turn.attempt.count === attempt.count)) {
      otherInput = input;
      break;
    }
    const turn = readAppCompactTurn(transcript, input);
    const planner = turn.steps.filter(step => isPlanner(step) && ['DONE', 'RUNNING'].includes(step.status));
    const model = effectiveModel(job.createIntent?.sourceModel);
    const models = planner.map(step => effectiveModel(step.model)).filter(Boolean);
    const stop = appCompactStopOutcome(job, transcript, input, 'target');
    const cancelled = stop === 'cancelled' || INTERRUPTED.test(input.status) ||
      turn.steps.some(step => INTERRUPTED.test(step.type) || INTERRUPTED.test(step.status));
    const failed = stop === 'failed' || FAILED.test(input.status) ||
      turn.steps.some(step => FAILED.test(step.type) || (isPlanner(step) && FAILED.test(step.status)));
    turns.push({
      attempt,
      input,
      cancelled,
      failed,
      modelUnavailable: planner.length > 0 && models.length === 0,
      mismatch: !!model && models.some(value => value !== model),
      verified: input.status === 'DONE' && !!model && models.includes(model) &&
        models.every(value => value === model) && hasAppNativePrefixThrough(transcript, input.stepIndex),
      terminal: planner.some(step => step.status === 'DONE' && !step.hasToolCalls),
    });
  }
  return { turns, otherInput };
}

function targetState(job, target, transcript, legacy) {
  const intent = job.createIntent;
  const runState = target.state?.runState;
  if (target.annotations?.archived === true) return { result: superseded('target_archived') };
  if (runState === CANCELLING) return { result: superseded('target_cancelled') };
  if (intent?.projectId === undefined || projectOf(target) !== intent.projectId) {
    return { result: waiting('target_project_unconfirmed') };
  }
  const model = effectiveModel(reportedModel(target));
  if (!legacy && model && model !== effectiveModel(intent.sourceModel)) {
    return { result: waiting('target_model_mismatch') };
  }
  if (!transcript.complete && transcript.missing !== true) return { result: waiting('target_transcript_unavailable') };
  const { turns, otherInput } = targetTurns(job, transcript, legacy);
  if (turns.some(turn => turn.cancelled)) return { result: superseded('target_cancelled') };
  const verified = turns.find(turn => turn.verified && !turn.cancelled);
  if (verified) return { verified, otherInput };
  if (otherInput) return { result: superseded('target_user_input') };
  if (turns.some(turn => turn.mismatch)) return { result: waiting('target_model_mismatch') };
  if (turns.some(turn => turn.modelUnavailable)) return { result: waiting('target_model_unconfirmed') };
  if (runState !== IDLE || nativeActive(transcript)) return { result: waiting('target_not_idle') };
  if (!reliablyEmpty(transcript) && !denseFromZero(transcript)) return { result: waiting('target_steps_unconfirmed') };
  if (legacy) return { result: waiting(turns.length ? 'target_turn_pending' : 'target_prompt_pending') };
  return {};
}

function sourceState(job, conversation, transcript) {
  const state = conversation.state?.runState;
  if (conversation.annotations?.archived === true) return superseded('source_archived');
  if (state === CANCELLING) return superseded('source_cancelled');
  if (!transcript.complete || transcript.lastStepIndex < job.armedAtStepIndex) return waiting('source_transcript_unavailable');
  const steps = transcript.steps.filter(step => step.stepIndex > job.armedAtStepIndex);
  let compacts = 0;
  const legacyResume = job.resumeAttempt && appCompactResumeText({ opRef: job.opRef, purpose: job.resumeAttempt.purpose });
  for (const step of steps.filter(step => step.isTurnInput)) {
    if (step.text === '/compact' && step.stepIndex > job.compactAttempt?.firstWatermark &&
        compacts < job.compactAttempt.count) {
      compacts++;
    } else if (step.text !== legacyResume || step.text === undefined) {
      return superseded('source_user_input');
    }
  }
  if (steps.some(step => INTERRUPTED.test(step.type) || INTERRUPTED.test(step.status))) return superseded('source_cancelled');
  if (state !== IDLE || nativeActive(transcript)) return waiting('source_not_idle');
  if (steps.length !== transcript.lastStepIndex - job.armedAtStepIndex ||
      !steps.every((step, index) => step.stepIndex === job.armedAtStepIndex + index + 1)) {
    return waiting('source_steps_unconfirmed');
  }
}

async function readSource(key, job) {
  if (key.readSource) {
    const source = await key.readSource();
    if (source.status === 'resumed') return { result: completed(undefined, source.reason) };
    return source.status === 'ok' ? source : { result: source };
  }
  const conversation = await getAppCompactConversation(key);
  const transcript = readAppCompactTranscript(key);
  return { conversation, transcript, result: sourceState(job, conversation, transcript) };
}

function stillAuthorized(key, job, source, target, progress) {
  const now = key.timing.nowMs();
  if (key.authorizeWrite?.() !== true || deadlineReached(key, job, progress, now) ||
      anomalySpent(progress, now) >= key.timing.anomalyBudgetMs) return false;
  if (source.conversation.state?.runState !== IDLE || source.conversation.annotations?.archived === true ||
      nativeActive(source.transcript) ||
      nativeSnapshot(readAppCompactTranscript(key)) !== nativeSnapshot(source.transcript)) return false;
  if (!target) return true;
  const { conversation, transcript } = target;
  const nativeKey = { conversationId: conversation.id, env: key.env };
  return conversation.state?.runState === IDLE && conversation.annotations?.archived !== true &&
    !nativeActive(transcript) && !loadSessionState(conversation.id, key.env).paused &&
    nativeSnapshot(readAppCompactTranscript(nativeKey)) === nativeSnapshot(transcript);
}

function deadlineReached(key, job, progress, now) {
  return now >= job.createdAtMs + key.timing.ticketDeadlineMs ||
    now >= progress.startedAtMs + key.timing.phaseDeadlineMs;
}

function anomalySpent(progress, now) {
  return progress.anomalyMs + (progress.abnormal ? Math.max(0, now - progress.checkedAtMs) : 0);
}

function saveProgress(key, job, patch, progressPatch = {}) {
  let changed = false;
  const before = job.handoverProgress;
  const now = key.timing.nowMs();
  const handedOver = updateAppCompactJob({
    ...key,
    nowMs: now,
    update: current => {
      if (current.handoverProgress?.revision !== before?.revision) return undefined;
      changed = true;
      return {
        ...patch,
        handoverProgress: {
          ...before, ...progressPatch,
          revision: (before?.revision ?? 0) + 1,
          lastCheckedAtMs: now,
        },
      };
    },
  });
  if (handedOver.status !== 'ok') return { result: fenced(handedOver.status) };
  return changed ? { job: handedOver.job } : { result: waiting('handover_progress_changed') };
}

function startStage(key, job, stage, fields = {}) {
  if (job.handoverProgress?.stage === stage) return { job };
  const now = key.timing.nowMs();
  const previousStart = job.sourceProgress?.stage === stage ? job.sourceProgress.startedAtMs : undefined;
  return saveProgress(key, job, {}, {
    stage, startedAtMs: previousStart ?? now,
    anomalyMs: 0, abnormal: false, reason: undefined, checkedAtMs: now, quiet: undefined, ...fields,
  });
}

function outcomeAtLimit(job, reason) {
  return job.handoverProgress.stage === 'title'
    ? completed(job.newConversationId, 'source_title_unconfirmed')
    : exhausted(reason, job.executionConversationId ?? job.newConversationId ?? job.createIntent?.responseId);
}

function wait(key, job, reason, abnormal, progressPatch) {
  const progress = job.handoverProgress;
  const now = key.timing.nowMs();
  const anomalyMs = anomalySpent(progress, now);
  const saved = saveProgress(key, job, {}, {
    ...progressPatch,
    ...(abnormal ? { quiet: undefined } : {}),
    anomalyMs, abnormal, reason, checkedAtMs: now,
  });
  if (saved.result) return saved.result;
  if (deadlineReached(key, job, progress, now) || anomalyMs >= key.timing.anomalyBudgetMs) {
    return outcomeAtLimit(job, reason);
  }
  return { ...waiting(reason), abnormal };
}

function effect(key, job, source, target, run) {
  return runAppCompactJobEffect({
    ...key,
    run: current => {
      if (current.handoverProgress.revision !== job.handoverProgress.revision ||
          !stillAuthorized(key, current, source, target, current.handoverProgress)) return undefined;
      return run(current);
    },
  });
}

function tagged(conversation, sourceId, intent) {
  return intent && isSafeConversationId(conversation?.id) && conversation.id !== sourceId &&
    projectOf(conversation) === intent.projectId && Array.isArray(conversation.metadata?.tags) &&
    conversation.metadata.tags.includes(intent.tag);
}

async function scanTargets(key, job) {
  const intent = job.createIntent;
  let scan = intent.scan ?? { pageTokens: [], candidateIds: [], emptyAtMs: null };
  if (scan.complete) return { job };
  for (let page = 0; page < 10; page++) {
    if (deadlineReached(key, job, job.handoverProgress, key.timing.nowMs())) break;
    let response;
    try {
      response = await postAppConversationService('ListConversations', {
        includeArchived: true, projectId: intent.projectId, pageSize: 100,
        ...(scan.nextPageToken ? { pageToken: scan.nextPageToken } : {}),
      }, key.env);
    } catch (error) {
      return { result: wait(key, job, rpcReason(error, 'creation_scan_unavailable'), true) };
    }
    const next = response?.nextPageToken;
    const tail = next === undefined || next === '';
    if (!Array.isArray(response?.conversations) || (!tail && (typeof next !== 'string' || scan.pageTokens.includes(next)))) {
      return { result: wait(key, job, 'creation_scan_incomplete', true) };
    }
    const found = response.conversations.map(item => item?.conversation ?? item)
      .filter(item => tagged(item, key.conversationId, intent)).map(item => item.id);
    const candidateIds = [...new Set([...scan.candidateIds, ...found])];
    scan = {
      ...scan, candidateIds, complete: tail, nextPageToken: tail ? undefined : next,
      pageTokens: tail ? [] : [...scan.pageTokens, next],
      ...(tail ? { completedAtMs: key.timing.nowMs() } : {}),
    };
    const saved = saveProgress(key, job, { createIntent: { ...job.createIntent, scan } });
    if (saved.result) return saved;
    job = saved.job;
    if (tail) return { job };
  }
  return { result: wait(key, job, 'creation_scan_pending', false) };
}

async function prepareCreation(key, job, source) {
  if (!launchable(job)) return exhausted('execution_already_selected', job.executionConversationId);
  const projectId = projectOf(source.conversation);
  if (projectId === undefined) return wait(key, job, 'source_project_unconfirmed', true);
  if (projectId === null) return exhausted(MODEL_UNAVAILABLE);
  const sourceModel = source.transcript.steps.findLast(step =>
    isPlanner(step) && MODEL_STARTED.test(step.status) && effectiveModel(step.model))?.model;
  const reported = reportedModel(source.conversation);
  const model = effectiveModel(reported) ? reported.trim() :
    (effectiveModel(sourceModel) === 'gemini-3.5-flash-lite' ? 'flash_lite' : sourceModel?.trim());
  if (!effectiveModel(sourceModel) || effectiveModel(model) !== effectiveModel(sourceModel)) {
    return exhausted(MODEL_UNAVAILABLE);
  }
  const sourceTitle = titleOf(source.conversation);
  if (!sourceTitle) return wait(key, job, 'source_title_unavailable', true);
  const intent = {
    opRef: job.opRef, tag: `compact-switch-${job.opRef}`, stage: 'ready', mode: 'empty',
    projectId, sourceTitle, sourceModel, model, attempts: [],
  };
  const prepared = saveProgress(key, job, { createIntent: intent });
  if (prepared.result) return prepared.result;
  return createTarget(key, prepared.job, source);
}

async function createTarget(key, job, source) {
  const intent = job.createIntent;
  const now = key.timing.nowMs();
  const previous = intent.attempts.at(-1);
  let model = intent.model;
  if (previous?.reason === 'model_rejected' && effectiveModel(model) === 'gemini-3.5-flash-lite') {
    model = model === 'flash_lite' ? 'gemini-3.5-flash-lite' : 'flash_lite';
  }
  const attempt = { count: intent.attempts.length + 1, sentAtMs: now, outcome: 'unknown', owner: key.owner.instanceId };
  if (attempt.count > 2 || !launchable(job)) return exhausted('creation_budget_exhausted');
  const next = { ...intent, stage: 'submitted', model, attempts: [...intent.attempts, attempt], scan: undefined };
  const prepared = saveProgress(key, job, { createIntent: next });
  if (prepared.result) return prepared.result;
  const active = prepared.job;
  const request = effect(key, active, source, undefined, current => {
    if (!launchable(current) || current.phase === 'source_wake') return;
    return postAppConversationService('CreateConversation', {
      projectId: intent.projectId, title: intent.sourceTitle + '（续）', model, tags: [intent.tag],
    }, key.env);
  });
  if (request.status !== 'ok') return fenced(request.status);
  let delivery = { outcome: 'not_sent', reason: 'write_unauthorized' };
  let responseId;
  if (request.value) {
    try {
      const response = await request.value;
      const id = response?.conversation?.id ?? response?.id;
      if (isSafeConversationId(id) && id !== key.conversationId) responseId = id;
      delivery = { outcome: responseId ? 'submitted' : 'unknown' };
    } catch (error) {
      delivery = appRpcDelivery(error);
    }
  }
  const recorded = saveProgress(key, active, {
    createIntent: request.value ? {
      ...next, ...(responseId ? { responseId } : {}), attempts: [...intent.attempts, { ...attempt, ...delivery }],
    } : intent,
  });
  if (recorded.result) return recorded.result;
  return wait(key, recorded.job, responseId ? 'creation_confirmed' : delivery.reason ?? 'creation_unconfirmed',
    !request.value || delivery.reason === 'permission_denied');
}

async function selectTarget(key, job, id, extraTargetIds) {
  const intent = job.createIntent;
  let conversation;
  try {
    conversation = await getAppCompactConversation({ ...key, conversationId: id });
  } catch (error) {
    return wait(key, job, rpcReason(error, 'target_rpc_unavailable'), true);
  }
  if (!tagged(conversation, key.conversationId, intent)) return wait(key, job, 'target_tag_unconfirmed', true);
  const transcript = readAppCompactTranscript({ conversationId: id, env: key.env });
  const state = targetState(job, conversation, transcript, false);
  if (state.result) return state.result.status === 'waiting' ? wait(key, job, state.result.reason, true) : state.result;
  if (!reliablyEmpty(transcript)) return wait(key, job, 'target_empty_unconfirmed', true);
  const source = await readSource(key, job);
  if (source.result) return source.result.status === 'waiting' ? wait(key, job, source.result.reason, true) : source.result;
  if (projectOf(source.conversation) !== intent.projectId) return wait(key, job, 'source_project_unconfirmed', true);
  const prepared = saveProgress(key, job, { createIntent: { ...intent, extraTargetIds } });
  if (prepared.result) return prepared.result;
  const selected = selectAppCompactExecution({
    ...key,
    executionConversationId: id,
    authorizeWrite: current => current.handoverProgress?.revision === prepared.job.handoverProgress.revision &&
      stillAuthorized(key, current, source, { conversation, transcript }, current.handoverProgress),
  });
  if (selected.status === 'write_unauthorized') return wait(key, prepared.job, selected.status, true);
  if (selected.status !== 'ok') return fenced(selected.status);
  const transition = startStage(key, selected.job, 'target');
  return transition.result ?? waiting('target_selected');
}

async function reconcileCreation(key, job, source, legacy) {
  const intent = job.createIntent;
  if (intent.opRef !== job.opRef || typeof intent.projectId !== 'string' || !intent.projectId || !intent.tag) {
    return wait(key, job, 'creation_intent_unconfirmed', true);
  }
  if (!legacy && intent.responseId && (intent.attempts.length === 1 || intent.scan?.complete)) {
    const ids = intent.scan?.candidateIds ?? [];
    return selectTarget(key, job, intent.responseId, ids.filter(id => id !== intent.responseId));
  }
  if (!legacy && !intent.attempts.length) return createTarget(key, job, source);

  const now = key.timing.nowMs();
  const previous = intent.attempts?.at(-1);
  const scan = intent.scan;
  if (!legacy && !intent.responseId && previous.outcome !== 'unknown' && now < previous.sentAtMs + key.timing.quietMs) {
    return wait(key, job, 'creation_visibility_wait', false);
  }
  if (scan?.emptyAtMs !== null && scan?.emptyAtMs !== undefined && now < scan.emptyAtMs + key.timing.quietMs) {
    return wait(key, job, 'creation_visibility_wait', false);
  }
  const found = await scanTargets(key, job);
  if (found.result) return found.result;
  const scanned = found.job;
  const verifiedScan = scanned.createIntent.scan;
  const ids = [...new Set([
    ...(intent.responseId ? [intent.responseId] : []),
    ...verifiedScan.candidateIds,
  ])];
  if (legacy) {
    if (ids.length === 1) return progressTarget(key, scanned, ids[0], true, true);
    // Unknown legacy creates may already have run a task. A new scan may find
    // the old target, but an empty scan cannot release the ticket to the source.
    const continued = saveProgress(key, scanned, { createIntent: { ...scanned.createIntent, scan: undefined } });
    if (continued.result) return continued.result;
    return wait(key, continued.job, ids.length ? 'legacy_target_ambiguous' : 'legacy_creation_unconfirmed', true);
  }
  if (ids.length) {
    const id = ids[0];
    return selectTarget(key, scanned, id, ids.filter(value => value !== id));
  }
  if (previous?.outcome === 'unknown' && verifiedScan.emptyAtMs === null) {
    const prepared = saveProgress(key, scanned, { createIntent: {
      ...scanned.createIntent, scan: { pageTokens: [], candidateIds: [], emptyAtMs: verifiedScan.completedAtMs },
    } });
    if (prepared.result) return prepared.result;
    return wait(key, prepared.job, 'creation_visibility_wait', false);
  }
  if (now < previous.sentAtMs + key.timing.quietMs) return wait(key, scanned, 'creation_visibility_wait', false);
  const fresh = await readSource(key, scanned);
  if (fresh.result) {
    return fresh.result.status === 'waiting' ? wait(key, scanned, fresh.result.reason, true) : fresh.result;
  }
  if (projectOf(fresh.conversation) !== intent.projectId) return wait(key, scanned, 'source_project_unconfirmed', true);
  if (previous.reason === 'permission_denied' && previous.owner === key.owner.instanceId) {
    return wait(key, scanned, 'permission_denied', true);
  }
  if (intent.attempts.length >= 2 || (previous.reason === 'model_rejected' && effectiveModel(intent.model) !== 'gemini-3.5-flash-lite')) {
    return launchable(scanned) && key.authorizeWrite?.() === true
      ? exhausted(MODEL_UNAVAILABLE) : wait(key, scanned, 'write_unauthorized', true);
  }
  return createTarget(key, scanned, fresh);
}

function quietObservation(key, job, transcript) {
  const now = key.timing.nowMs();
  const fingerprint = nativeSnapshot(transcript);
  const previous = job.handoverProgress.quiet;
  const same = previous?.fingerprint === fingerprint && now - previous.checkedAtMs <= key.timing.observationGapMs;
  return { fingerprint, checkedAtMs: now, sinceMs: same ? previous.sinceMs : now };
}

async function sendTarget(key, job, source, target) {
  const prior = job.targetAttempt;
  const now = key.timing.nowMs();
  const attempt = {
    count: (prior?.count ?? 0) + 1,
    sentAtMs: now,
    watermark: target.transcript.lastStepIndex,
    outcome: 'unknown',
  };
  const attempts = [...(prior?.attempts ?? []), attempt];
  const targetAttempt = { count: attempt.count, attempts };
  const prepared = saveProgress(key, job, { targetAttempt }, { quiet: undefined });
  if (prepared.result) return prepared.result;
  const active = prepared.job;
  let delivery;
  let reason;
  try {
    const result = await sendAppHandoverPrompt({
      ...key, targetId: target.conversation.id, attemptNo: attempt.count,
      authorizeWrite: current => current.handoverProgress?.revision === active.handoverProgress.revision &&
        stillAuthorized(key, current, source, target, current.handoverProgress),
    });
    if (result.status === 'ok') delivery = { outcome: 'submitted' };
    else if (result.status === 'attempt_already_dispatched') delivery = { outcome: 'unknown' };
    else reason = result.status;
  } catch (error) {
    delivery = appRpcDelivery(error);
  }
  const recorded = saveProgress(key, active, {
    targetAttempt: delivery ? { ...targetAttempt, attempts: [...attempts.slice(0, -1), { ...attempt, ...delivery }] } : prior,
  });
  if (recorded.result) return recorded.result;
  return wait(key, recorded.job, reason ?? delivery.reason ?? 'target_turn_pending',
    !!reason || delivery.reason === 'permission_denied');
}

async function progressTarget(key, job, id, legacy, fromTag = false) {
  const conversation = await getAppCompactConversation({ ...key, conversationId: id });
  if ((!legacy || fromTag) && !tagged(conversation, key.conversationId, job.createIntent)) {
    return wait(key, job, 'target_tag_unconfirmed', true);
  }
  if (fromTag) {
    const recorded = recordLegacyAppHandoverTarget({ ...key, targetId: id, nowMs: key.timing.nowMs() });
    if (recorded.status !== 'ok') {
      const result = fenced(recorded.status);
      return result.status === 'waiting' ? wait(key, job, result.reason, true) : result;
    }
    job = recorded.job;
    if (conversation.annotations?.archived === true) {
      const settled = markAppCompactTargetSettled({ ...key, targetId: id, nowMs: key.timing.nowMs() });
      return settled.status === 'ok' ? superseded('target_archived') : fenced(settled.status);
    }
  }
  const transcript = readAppCompactTranscript({ conversationId: id, env: key.env });
  if (loadSessionState(id, key.env).paused) return superseded('target_paused');
  const state = targetState(job, conversation, transcript, legacy);
  if (state.result) {
    return state.result.status === 'waiting' ? wait(key, job, state.result.reason, true) : state.result;
  }
  if (state.verified) {
    if (deadlineReached(key, job, job.handoverProgress, key.timing.nowMs())) {
      return outcomeAtLimit(job, 'target_turn_pending');
    }
    const source = await readSource(key, job);
    if (source.result) {
      return source.result.status === 'waiting' ? wait(key, job, source.result.reason, true) : source.result;
    }
    if (projectOf(source.conversation) !== job.createIntent.projectId ||
        !stillAuthorized(key, job, source, undefined, job.handoverProgress) ||
        nativeSnapshot(readAppCompactTranscript({ conversationId: id, env: key.env })) !== nativeSnapshot(transcript)) {
      return wait(key, job, 'write_unauthorized', true);
    }
    const bound = bindAppHandoverTarget({
      ...key, newConversationId: id, attemptNo: legacy ? undefined : state.verified.attempt.count,
    });
    if (bound.status !== 'ok') return wait(key, job, bound.status, true);
    const transition = startStage(key, bound.job, 'title', { verifiedTargetAtMs: key.timing.nowMs() });
    if (transition.result) return transition.result;
    return progressTitle(key, transition.job, id, legacy);
  }
  const prior = job.targetAttempt;
  if (prior) {
    const quiet = quietObservation(key, job, transcript);
    const last = prior.attempts.at(-1);
    const now = key.timing.nowMs();
    if (now - quiet.sinceMs < key.timing.quietMs ||
        (prior.count < 3 && now - last.sentAtMs < key.timing.retryMs[prior.count - 1])) {
      return wait(key, job, 'target_retry_wait', false, { quiet });
    }
    if (prior.count >= 3) return exhausted('target_delivery_exhausted', id);
  } else if (!reliablyEmpty(transcript)) {
    return wait(key, job, 'target_empty_unconfirmed', true);
  }
  const source = await readSource(key, job);
  if (source.result) {
    return source.result.status === 'waiting' ? wait(key, job, source.result.reason, true) : source.result;
  }
  if (projectOf(source.conversation) !== job.createIntent.projectId) {
    return wait(key, job, 'source_project_unconfirmed', true);
  }
  return sendTarget(key, job, source, { conversation, transcript });
}

async function progressTitle(key, job, id, legacy) {
  const source = await readSource(key, job);
  if (!source.conversation || source.result) {
    return source.result?.status === 'superseded'
      ? completed(id, 'source_title_unconfirmed')
      : wait(key, job, source.result?.reason ?? 'source_title_unavailable', true);
  }
  const expected = job.createIntent.sourceTitle;
  const title = titleOf(source.conversation);
  if (title === expected + HANDOVER_MARK) return completed(id);
  if (title && title !== expected) return completed(id, 'source_title_changed');
  if (!title) return wait(key, job, 'source_title_unavailable', true);
  if (projectOf(source.conversation) !== job.createIntent.projectId) {
    return completed(id, 'source_title_unconfirmed');
  }
  const previous = job.sourceTitleAttempt;
  const now = key.timing.nowMs();
  if (previous && now - (previous.sentAtMs ?? job.handoverProgress.startedAtMs) < key.timing.quietMs) {
    return wait(key, job, 'source_title_pending', false);
  }
  if (previous?.count >= 2) return completed(id, 'source_title_unconfirmed');
  const conversation = await getAppCompactConversation({ ...key, conversationId: id });
  const transcript = readAppCompactTranscript({ conversationId: id, env: key.env });
  const state = targetState(job, conversation, transcript, legacy);
  if (state.result?.status === 'superseded' || state.otherInput) return completed(id, 'source_title_unconfirmed');
  if (!state.verified || conversation.state?.runState !== IDLE || nativeActive(transcript)) {
    return wait(key, job, state.result?.reason ?? 'target_not_idle', true);
  }
  const fresh = await readSource(key, job);
  if (fresh.result) {
    return fresh.result.status === 'superseded' ? completed(id, 'source_title_unconfirmed') :
      wait(key, job, fresh.result.reason, true);
  }
  const freshTitle = titleOf(fresh.conversation);
  if (freshTitle === expected + HANDOVER_MARK) return completed(id);
  if (freshTitle && freshTitle !== expected) return completed(id, 'source_title_changed');
  if (!freshTitle || projectOf(fresh.conversation) !== job.createIntent.projectId) {
    return wait(key, job, 'source_title_unavailable', true);
  }
  const attempt = { count: (previous?.count ?? 0) + 1, sentAtMs: now, outcome: 'unknown' };
  const prepared = saveProgress(key, job, { sourceTitleAttempt: attempt });
  if (prepared.result) return prepared.result;
  const request = effect(key, prepared.job, fresh, { conversation, transcript }, () =>
    postAppConversationService('UpdateConversation', {
      conversationId: key.conversationId,
      annotations: { title: expected + HANDOVER_MARK },
    }, key.env));
  if (request.status !== 'ok') return fenced(request.status);
  let delivery;
  if (request.value) {
    try {
      await request.value;
      delivery = { outcome: 'submitted' };
    } catch (error) {
      delivery = appRpcDelivery(error);
    }
  }
  const recorded = saveProgress(key, prepared.job, {
    sourceTitleAttempt: delivery ? { ...attempt, ...delivery } : previous,
  });
  if (recorded.result) return recorded.result;
  if (!request.value) return wait(key, recorded.job, 'write_unauthorized', true);
  const reread = await getAppCompactConversation(key);
  if (titleOf(reread) === expected + HANDOVER_MARK) return completed(id);
  return wait(key, recorded.job, delivery.reason ?? 'source_title_pending', false);
}

function legacyTurnSettledBeforeSuccessorWork(transcript, { turns, otherInput }) {
  const [original] = turns;
  if (!original || !otherInput) return false;
  const latest = transcript.steps.findLast(step => step.isTurnInput);
  if (!latest.text || latest.status !== 'DONE' || transcript.explicitInputs.some(input =>
    input.stepIndex >= otherInput.stepIndex && input.text === original.input.text)) return false;
  if (original.input.turnId && transcript.steps.some(step =>
    step.stepIndex >= otherInput.stepIndex && step.turnId === original.input.turnId)) return false;
  const planner = readAppCompactTurn(transcript, original.input).steps.findLast(isPlanner);
  if (planner && /^(?:RUNNING|PENDING|IN_PROGRESS|STARTED|QUEUED)$/.test(planner.status)) return false;
  return original.cancelled || original.failed ||
    (original.verified && planner?.status === 'DONE' && !planner.hasToolCalls);
}

// The worker invokes this on a new request, never as a timer for terminal tickets.
export async function readAppCompactTargetResolution({
  job, expectedTargetId, env = process.env, getConversation = getAppCompactConversation, readTranscript = readAppCompactTranscript,
}) {
  const legacy = job.createIntent?.mode !== 'empty';
  const knownId = job.executionConversationId ?? job.newConversationId ?? job.createIntent?.responseId;
  let verifiedId = knownId ?? job.verifiedLegacyTargetId;
  const id = verifiedId ?? scannedLegacyAppHandoverTargetId(job);
  const unresolved = reason => ({ status: 'waiting', reason, ...(verifiedId ? { newConversationId: verifiedId } : {}) });
  if (!isSafeConversationId(id) || id === job.conversationId) return waiting('target_unknown');
  if (expectedTargetId !== undefined && (expectedTargetId !== id || job.routingPolicy === 3 || !legacy ||
    job.finishedAtMs === undefined || job.createIntent?.opRef !== job.opRef)) return waiting('target_unconfirmed');
  const expectedProject = job.createIntent?.projectId;
  if (typeof expectedProject !== 'string' || !expectedProject) return unresolved('target_unconfirmed');
  try {
    const target = await getConversation({ conversationId: id, env });
    if (target?.id !== id || projectOf(target) !== expectedProject ||
        (!knownId && !tagged(target, job.conversationId, job.createIntent))) return unresolved('target_unconfirmed');
    verifiedId = id;
    if (target.annotations?.archived === true) {
      return { status: 'settled', reason: 'target_archived', newConversationId: id };
    }
    const runState = target.state?.runState;
    if (runState !== IDLE && !(expectedTargetId && runState === RUNNING)) return unresolved('target_not_idle');
    const transcript = readTranscript({ conversationId: id, env });
    if (!expectedTargetId && nativeActive(transcript)) return unresolved('target_not_idle');
    if (!denseFromZero(transcript) && !reliablyEmpty(transcript)) return unresolved('target_steps_unconfirmed');
    const observed = targetTurns(job, transcript, legacy);
    if (expectedTargetId) {
      return legacyTurnSettledBeforeSuccessorWork(transcript, observed)
        ? { status: 'settled', reason: 'target_turn_settled', newConversationId: id }
        : unresolved('target_delivery_unconfirmed');
    }
    const { turns } = observed;
    const unsettled = (job.targetAttempt?.attempts ?? []).filter(attempt =>
      !['not_sent', 'rejected'].includes(attempt.outcome) || turns.some(turn => turn.attempt.count === attempt.count));
    const settled = turn => turn.terminal || turn.cancelled || turn.failed;
    if (legacy ? turns.length > 0 && turns.every(settled) :
        (job.targetAttempt?.count ?? 0) >= (job.deliveryIssued?.target ?? 0) &&
        unsettled.every(attempt => turns.some(turn => turn.attempt.count === attempt.count && settled(turn)))) {
      return { status: 'settled', reason: 'target_turn_settled', newConversationId: id };
    }
    return unresolved('target_delivery_unconfirmed');
  } catch (error) {
    return unresolved(rpcReason(error, 'target_rpc_unavailable'));
  }
}

export async function resumeInNewConversation({ conversationId, ticket, evidence, env = process.env }) {
  const timing = { ...DEFAULT_TIMING, ...evidence?.timing };
  const key = {
    conversationId, ticket, env, timing, owner: evidence?.owner,
    authorizeWrite: evidence?.authorizeWrite, readSource: evidence?.readSource,
  };
  if (key.owner?.pid !== process.pid || !key.owner.instanceId) return waiting('not_owner');
  const current = runAppCompactJobEffect({ ...key, run: job => job });
  if (current.status !== 'ok') return fenced(current.status);
  const initial = current.value;
  if (initial.executionConversationId === conversationId) return exhausted('execution_already_selected');
  const legacy = !!initial.createIntent && initial.createIntent.mode !== 'empty';
  const confirmed = initial.newConversationId && (!legacy || initial.handoverProgress?.verifiedTargetAtMs !== undefined);
  const targetId = initial.executionConversationId ?? initial.newConversationId ?? (legacy && initial.createIntent.responseId);
  const stage = confirmed ? 'title' : targetId ? 'target' : 'creation';
  const started = startStage(key, initial, stage);
  if (started.result) return started.result;
  const job = started.job;
  const progress = job.handoverProgress;
  const now = timing.nowMs();
  if (deadlineReached(key, job, progress, now) || anomalySpent(progress, now) >= timing.anomalyBudgetMs) {
    return outcomeAtLimit(job, progress.reason ?? 'handover_deadline_exceeded');
  }
  try {
    if (confirmed) return await progressTitle(key, job, initial.newConversationId, legacy);
    if (targetId) return await progressTarget(key, job, targetId, legacy);
    const source = await readSource(key, job);
    if (source.result) {
      return source.result.status === 'waiting' ? wait(key, job, source.result.reason, true) : source.result;
    }
    if (legacy && job.createIntent.wake) return wait(key, job, 'legacy_source_wake_unconfirmed', true);
    if (!job.createIntent) return await prepareCreation(key, job, source);
    return await reconcileCreation(key, job, source, legacy);
  } catch (error) {
    return wait(key, job, rpcReason(error, 'handover_rpc_unavailable'), true);
  }
}
