import {
  appCompactResumeText,
  appRpcDelivery,
  bindAppHandoverTarget,
  buildAppHandoverPrompt,
  getAppCompactConversation,
  isSafeConversationId,
  postAppConversationService,
  readAppCompactTranscript,
  runAppCompactJobEffect,
  updateAppCompactJob,
} from './core.mjs';

const HANDOVER_MARK = '（已交接）';
const MODEL_UNAVAILABLE = 'source_model_unavailable';
const FLASH_LITE_SELECTOR = 'flash_lite';
const FLASH_LITE_MODEL = 'gemini-3.5-flash-lite';
const INTERRUPTED_STEP = /^(?:CANCELLED|CANCELED|ABORTED|TURN_ABORTED|TASK_ABORTED)$/;
const FAILED_STEP = /^(?:FAILED|ERROR|REJECTED)$/;
const FAILED_TURN = /^(?:TURN_FAILED|TURN_REJECTED)$/;
const MODEL_STARTED = /^(?:DONE|COMPLETED|SUCCESS|OK|RUNNING|IN_PROGRESS)$/;

const waiting = reason => ({ status: 'waiting', reason });
const completed = (newConversationId, reason) => ({
  status: 'completed',
  ...(newConversationId ? { newConversationId } : {}),
  ...(reason ? { reason } : {}),
});

function fenced(result) {
  return result.status === 'superseded' || result.status === 'finished'
    ? { status: 'superseded', reason: result.status }
    : waiting(result.status);
}

function rpcReason(error, reason) {
  if (error.statusCode === 401 || error.statusCode === 403) return 'permission_denied';
  if (error.statusCode === 404) return 'conversation_unavailable';
  return reason;
}

function canWrite(key) {
  try {
    return typeof key.authorizeWrite === 'function' && key.authorizeWrite() === true;
  } catch {
    return false;
  }
}

function conversationRpc(key, method, body) {
  return postAppConversationService(method, body, key.env);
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

function selectorOf(conversation, sourceModel) {
  const selector = conversation.metadata?.modelSelector ?? conversation.metadata?.model;
  if (typeof selector === 'string' && selector.trim() === selector && selector) return selector;
  // This pair was verified against the model recorded in an actual App run.
  return sourceModel === FLASH_LITE_MODEL ? FLASH_LITE_SELECTOR : sourceModel;
}

function effectiveModel(model) {
  const id = model?.trim();
  return id === FLASH_LITE_SELECTOR ? FLASH_LITE_MODEL : id;
}

function modelTurn(transcript, input) {
  const nextInput = transcript.lifecycleEvents.reduce((next, event) =>
    event.kind === 'user' && event.stepIndex > input.stepIndex ? Math.min(next, event.stepIndex) : next, Infinity);
  const steps = transcript.steps.filter(step => step.stepIndex > input.stepIndex && step.stepIndex < nextInput);
  const planner = steps.filter(isPlannerModelStep);
  return { steps, planner, latest: nextInput === Infinity };
}

function isPlannerModelStep(step) {
  return step.type === 'PLANNER_RESPONSE' && step.source === 'MODEL';
}

function resumeFailed(job, input, turn) {
  return FAILED_STEP.test(input.status) ||
    (turn.planner.length > 0 && turn.planner.every(step => FAILED_STEP.test(step.status))) ||
    turn.steps.some(step => FAILED_TURN.test(step.type)) ||
    (job.resumeStop?.stepIndex === input.stepIndex && job.resumeStop.outcome === 'failed');
}

function sourceEvidence(job, conversation, env, checkCheckpoint = false) {
  const transcript = readAppCompactTranscript({
    conversationId: job.conversationId, afterStepIndex: job.armedAtStepIndex, env,
  });
  const compact = job.compactAttempt;
  const resume = job.resumeAttempt;
  const wake = job.createIntent?.wake;
  if (!transcript.complete || transcript.lastStepIndex < Math.max(
    job.armedAtStepIndex, compact?.watermark ?? -1, resume?.watermark ?? -1, wake?.sentAfter ?? -1,
  )) return { result: waiting('source_transcript_unavailable') };

  const steps = transcript.steps.filter(step => job.armedAtStepIndex >= 0 || step.timestampMs >= job.createdAtMs);
  const inputs = steps.filter(step => step.text !== undefined);
  const resumeText = resume && appCompactResumeText({ opRef: job.opRef, purpose: resume.purpose });
  const wakeText = appCompactResumeText({ opRef: job.opRef, purpose: MODEL_UNAVAILABLE });
  const compactInputs = [];
  const resumeInputs = [];
  let wakeInput;
  let otherInput;
  for (const input of inputs) {
    if (input.text === '/compact' && input.stepIndex > compact?.firstWatermark &&
      compactInputs.length < compact.count) {
      compactInputs.push(input);
    } else if (input.text === resumeText && input.stepIndex > resume.firstWatermark &&
      resumeInputs.length < (resume.count ?? 1)) {
      resumeInputs.push(input);
    } else if (input.text === wakeText && input.stepIndex > wake?.sentAfter && !wakeInput) {
      wakeInput = input;
    } else {
      otherInput = input;
      break;
    }
  }

  const resumeTurns = resumeInputs.map(input => ({ input, turn: modelTurn(transcript, input) }));
  const failedResumeSteps = new Set(resumeTurns.flatMap(({ turn }) => turn.steps.filter(step =>
    !INTERRUPTED_STEP.test(step.type) && !INTERRUPTED_STEP.test(step.status) &&
    (FAILED_TURN.test(step.type) || (isPlannerModelStep(step) && FAILED_STEP.test(step.status))))
    .map(step => step.stepIndex)));
  const state = conversation.state?.runState;
  if (state === 'RUN_STATE_CANCELLING' || resumeTurns.some(({ input }) => INTERRUPTED_STEP.test(input.status) ||
    (job.resumeStop?.stepIndex === input.stepIndex && job.resumeStop.outcome === 'cancelled')) ||
    transcript.lifecycleEvents.some(event =>
    event.kind === 'aborted' && event.stepIndex > job.armedAtStepIndex &&
    (job.armedAtStepIndex >= 0 || event.timestampMs >= job.createdAtMs) && !failedResumeSteps.has(event.stepIndex))) {
    return { result: { status: 'superseded', reason: 'source_cancelled' } };
  }
  const started = (input, turn) => input.status === 'DONE' && (
    (state === 'RUN_STATE_RUNNING' && turn.latest) || turn.planner.some(step => MODEL_STARTED.test(step.status)));
  if (resumeTurns.some(({ input, turn }) => started(input, turn))) {
    return { result: completed(undefined, 'source_resumed') };
  }
  if (otherInput) return { result: { status: 'superseded', reason: 'source_user_input' } };
  if (wake) {
    const observed = wakeInput && started(wakeInput, modelTurn(transcript, wakeInput));
    return { result: waiting(observed ? 'source_wake_observed' : 'source_wake_pending') };
  }
  if (resume) {
    const exhausted = job.resumeExhausted;
    const failedInputs = exhausted?.inputStepIndexes;
    const legacyUnaccounted = resume.count > 1 && resume.deliveryPolicy !== 2 && resumeInputs.length < resume.count;
    const notDelivered = exhausted?.basis === 'not_delivered' && resumeInputs.length === 0 &&
      ((resume.outcome === 'not_sent' && (resume.count === 1 || resume.deliveryPolicy === 2)) ||
        (resume.outcome === 'rejected' && resume.deliveryPolicy === 2));
    const rejectedTurn = !legacyUnaccounted && exhausted?.basis === 'turn_failed' && Array.isArray(failedInputs) &&
      failedInputs.length > 0 && failedInputs.length === resumeTurns.length &&
      resumeTurns.every(({ input, turn }, i) => input.stepIndex === failedInputs[i] && resumeFailed(job, input, turn));
    // A's two IDLE observations cover only the input steps in its snapshot.
    // A late copy needs fresh observations unless it already proves a turn.
    if ((!notDelivered && !rejectedTurn) || !Number.isSafeInteger(exhausted.stepIndex) ||
      !Number.isFinite(exhausted.observedAtMs) || exhausted.observedAtMs <= 0 ||
      exhausted.stepIndex < (resume.watermark ?? resume.firstWatermark) ||
      transcript.lastStepIndex < exhausted.stepIndex ||
      resumeInputs.at(-1)?.stepIndex > exhausted.stepIndex) {
      return { result: waiting('source_resume_unconfirmed') };
    }
  }
  if (state !== 'RUN_STATE_IDLE' || !steps.some(step => step.stepIndex === transcript.terminalStepIndex)) {
    return { result: waiting('source_not_idle') };
  }
  if (checkCheckpoint && !job.resumeAttempt && steps.some(step => step.type === 'CHECKPOINT' &&
    step.source === 'SYSTEM' && step.status === 'DONE' && compactInputs.some(input => input.stepIndex < step.stepIndex))) {
    return { result: waiting('source_checkpoint_observed') };
  }
  return { transcript };
}

function writeIntent(key, before, patch) {
  let changed = false;
  const result = updateAppCompactJob({
    ...key,
    update: job => {
      const current = job.createIntent;
      if (job.newConversationId || !sameIntent(current, before)) return;
      changed = true;
      return { createIntent: patch ? { ...current, ...patch } : undefined };
    },
  });
  if (result.status !== 'ok') return fenced(result);
  return changed ? undefined : waiting('handover_progress_changed');
}

function sameIntent(current, before) {
  return current?.stage === before?.stage && current?.model === before?.model &&
    current?.responseId === before?.responseId && current?.wake?.sentAfter === before?.wake?.sentAfter &&
    current?.retryAtMs === before?.retryAtMs && current?.rejectedBy === before?.rejectedBy &&
    current?.deliveryPolicy === before?.deliveryPolicy;
}

async function findTaggedTarget(key, intent) {
  const candidates = new Set();
  let pageToken;
  const pages = new Set();
  do {
    const response = await conversationRpc(key, 'ListConversations', {
      includeArchived: true,
      pageSize: 100,
      projectId: intent.projectId,
      ...(pageToken ? { pageToken } : {}),
    });
    if (!Array.isArray(response?.conversations)) return { status: 'incomplete' };
    for (const item of response.conversations) {
      const conversation = item?.conversation ?? item;
      const tags = conversation?.metadata?.tags;
      if (isSafeConversationId(conversation?.id) && conversation.id !== key.conversationId &&
        projectOf(conversation) === intent.projectId && Array.isArray(tags) && tags.includes(intent.tag)) {
        candidates.add(conversation.id);
      }
    }
    pageToken = response?.nextPageToken;
    if (candidates.size > 1) return { status: 'ambiguous' };
    if (pageToken === undefined || pageToken === '') break;
    if (typeof pageToken !== 'string' || pages.has(pageToken) || pages.size >= 9) return { status: 'incomplete' };
    pages.add(pageToken);
  } while (true);
  return candidates.size === 1 ? { status: 'found', id: [...candidates][0] } : { status: 'absent' };
}

function writeTitleAttempt(key, newConversationId, before, next) {
  let changed = false;
  const result = updateAppCompactJob({ ...key, update: job => {
    const current = job.sourceTitleAttempt;
    if (job.newConversationId !== newConversationId || current?.count !== before?.count ||
      current?.outcome !== before?.outcome) return;
    changed = true;
    return { sourceTitleAttempt: next };
  } });
  if (result.status !== 'ok') return fenced(result);
  if (!changed) return waiting('handover_progress_changed');
}

async function finishTarget(key, job, newConversationId, fromTag = false) {
  const intent = job.createIntent;
  const target = await getAppCompactConversation({ ...key, conversationId: newConversationId });
  if (projectOf(target) !== intent.projectId) return waiting('target_project_unconfirmed');
  if (fromTag && !(Array.isArray(target.metadata?.tags) && target.metadata.tags.includes(intent.tag))) {
    return waiting('target_tag_unconfirmed');
  }

  const transcript = readAppCompactTranscript({ conversationId: newConversationId, env: key.env });
  const first = transcript.firstExplicitInput;
  if (!transcript.complete || !first) return waiting('target_prompt_pending');
  if (first.text !== buildAppHandoverPrompt({ job }).trim()) {
    return waiting('target_prompt_mismatch');
  }
  const { planner, latest } = modelTurn(transcript, first);
  const running = latest && target.state?.runState === 'RUN_STATE_RUNNING';
  const started = planner.filter(step => MODEL_STARTED.test(step.status));
  if (first.status !== 'DONE' || (!running && started.length === 0)) return waiting('target_turn_pending');
  const models = started.map(step => effectiveModel(step.model)).filter(Boolean);
  if (models.length === 0) return waiting('target_model_unconfirmed');
  if (models.some(model => model !== effectiveModel(intent.sourceModel))) return waiting('target_model_mismatch');

  const source = await getAppCompactConversation(key);
  if (projectOf(source) !== intent.projectId) return waiting('source_project_unconfirmed');
  const binding = runAppCompactJobEffect({
    ...key,
    run: current => sourceEvidence(current, source, key.env).result,
  });
  if (binding.status !== 'ok') return fenced(binding);
  if (binding.value) return binding.value;

  const bound = bindAppHandoverTarget({ ...key, newConversationId });
  if (bound.status !== 'ok') return fenced(bound);
  const title = titleOf(source);
  if (!title) return waiting('source_title_unavailable');
  if (title.endsWith(HANDOVER_MARK) || title !== intent.sourceTitle) return completed(newConversationId);

  const previous = bound.job.sourceTitleAttempt;
  if (previous && !['not_sent', 'rejected'].includes(previous.outcome)) return waiting('source_title_pending');
  if (previous?.reason === 'permission_denied' && previous.owner === key.owner.instanceId) {
    return waiting('permission_denied');
  }
  const attempt = { count: (previous?.count ?? 0) + 1, outcome: 'unknown', owner: key.owner.instanceId };
  const prepared = writeTitleAttempt(key, newConversationId, previous, attempt);
  if (prepared) return prepared;

  const effect = runAppCompactJobEffect({
    ...key,
    run: current => {
      const { result } = sourceEvidence(current, source, key.env);
      if (result) return { blocked: result };
      if (current.newConversationId !== newConversationId) return { blocked: waiting('target_conflict') };
      if (!canWrite(key)) return { blocked: waiting('write_unauthorized') };
      return { request: conversationRpc(key, 'UpdateConversation', {
        conversationId: key.conversationId,
        annotations: { title: title + HANDOVER_MARK },
      }) };
    },
  });
  if (effect.status !== 'ok') return fenced(effect);
  if (effect.value.blocked) {
    return writeTitleAttempt(key, newConversationId, attempt, { ...attempt, outcome: 'not_sent' }) ?? effect.value.blocked;
  }
  let delivery;
  try {
    await effect.value.request;
    delivery = { outcome: 'submitted' };
  } catch (error) {
    delivery = appRpcDelivery(error);
  }
  const recorded = writeTitleAttempt(key, newConversationId, attempt, { ...attempt, ...delivery });
  if (recorded) return recorded;
  if (delivery.reason === 'permission_denied') return waiting(delivery.reason);
  const reread = await getAppCompactConversation(key);
  const checked = runAppCompactJobEffect({
    ...key,
    run: current => sourceEvidence(current, reread, key.env).result,
  });
  if (checked.status !== 'ok') return fenced(checked);
  if (checked.value) return checked.value;
  const updatedTitle = titleOf(reread);
  return updatedTitle && updatedTitle !== title ? completed(newConversationId) : waiting('source_title_pending');
}

function deferToSourceWake(key, job, reason) {
  return writeIntent(key, job.createIntent, { opRef: job.opRef, stage: 'model_unavailable', reason }) ??
    waiting(MODEL_UNAVAILABLE);
}

async function createTarget(key, job, source) {
  const intent = job.createIntent;
  const submitted = { ...intent, stage: 'submitted', deliveryPolicy: 2, retryAtMs: undefined, rejectedBy: undefined };
  const preparation = writeIntent(key, intent, submitted);
  if (preparation) return preparation;
  const effect = runAppCompactJobEffect({
    ...key,
    run: current => {
      if (current.newConversationId || !sameIntent(current.createIntent, submitted)) {
        return { blocked: waiting('handover_progress_changed') };
      }
      const { result } = sourceEvidence(current, source, key.env, true);
      if (result) return { blocked: result };
      if (!canWrite(key)) return { blocked: waiting('write_unauthorized') };
      return { request: conversationRpc(key, 'CreateConversation', {
        projectId: intent.projectId,
        title: intent.sourceTitle + '（续）',
        model: intent.model,
        tags: [intent.tag],
        prompt: [{ text: buildAppHandoverPrompt({ job: current }) }],
      }) };
    },
  });
  if (effect.status !== 'ok') return fenced(effect);
  if (!effect.value.request) {
    const { blocked } = effect.value;
    const reset = blocked.reason === 'source_checkpoint_observed' ? undefined : { ...intent, deliveryPolicy: intent.deliveryPolicy };
    return writeIntent(key, submitted, reset) ?? blocked;
  }
  let response;
  try {
    response = await effect.value.request;
  } catch (error) {
    const { outcome, reason } = appRpcDelivery(error);
    if (outcome === 'not_sent') return writeIntent(key, submitted, { stage: 'ready' }) ?? waiting('creation_not_sent');
    if (reason === 'model_rejected') {
      return writeIntent(key, submitted, { stage: 'model_rejected' }) ?? waiting('model_rejected');
    }
    if (reason === 'rate_limited') {
      const delay = Math.min((intent.rateLimitDelayMs ?? 500) * 2, 30_000);
      return writeIntent(key, submitted, {
        stage: 'ready', retryAtMs: Date.now() + delay, rateLimitDelayMs: delay,
      }) ?? waiting('creation_rate_limited');
    }
    if (outcome === 'rejected') {
      return writeIntent(key, submitted, { stage: 'rejected', reason, rejectedBy: key.owner.instanceId }) ?? waiting(reason);
    }
    return waiting('creation_unconfirmed');
  }
  const id = response?.conversation?.id ?? response?.id;
  if (!isSafeConversationId(id) || id === key.conversationId) return waiting('creation_unconfirmed');
  const recorded = writeIntent(key, submitted, { responseId: id });
  if (recorded?.status === 'superseded') return recorded;
  const current = runAppCompactJobEffect({ ...key, run: active => active });
  if (current.status !== 'ok') return fenced(current);
  if (current.value.newConversationId && current.value.newConversationId !== id) return waiting('target_conflict');
  return finishTarget(key, current.value, id);
}

export async function resumeInNewConversation({ conversationId, ticket, evidence, env = process.env }) {
  const key = { conversationId, ticket, owner: evidence?.owner, authorizeWrite: evidence?.authorizeWrite, env };
  if (key.owner?.pid !== process.pid || !key.owner.instanceId) return waiting('not_owner');
  const current = runAppCompactJobEffect({ ...key, run: job => job });
  if (current.status !== 'ok') return fenced(current);
  const job = current.value;
  const intent = job.createIntent;
  try {
    const existing = job.newConversationId ?? intent?.responseId;
    const retryDenied = intent?.deliveryPolicy === 2 && intent.stage === 'rejected' && intent.reason === 'permission_denied' &&
      intent.rejectedBy !== key.owner.instanceId;
    const legacyUncertain = intent && intent.deliveryPolicy !== 2 &&
      (['rejected', 'model_rejected'].includes(intent.stage) || (intent.stage === 'ready' &&
        (intent.rateLimitDelayMs !== undefined || intent.aliasTried)));
    const mayCreate = !existing && !legacyUncertain && (!intent || ['ready', 'model_rejected'].includes(intent.stage) || retryDenied);
    const target = !existing && intent && (mayCreate || legacyUncertain || intent.stage === 'submitted')
      ? await findTaggedTarget(key, intent) : undefined;
    const source = await getAppCompactConversation(key);
    const { transcript, result } = sourceEvidence(job, source, env, mayCreate);
    if (result) {
      if (result.reason === 'source_checkpoint_observed' && intent) {
        return writeIntent(key, intent, undefined) ?? result;
      }
      return result;
    }
    if (existing) return await finishTarget(key, job, existing);
    if (target) {
      if (target.status === 'found') {
        const submitted = { ...intent, stage: 'submitted' };
        if (intent.stage !== 'submitted') {
          const error = writeIntent(key, intent, submitted);
          if (error) return error;
        }
        return await finishTarget(key, { ...job, createIntent: submitted }, target.id, true);
      }
      if (target.status !== 'absent' || !mayCreate) return waiting('creation_unconfirmed');
    }
    if (intent?.stage === 'rejected' && !retryDenied) return waiting(intent.reason);
    if (intent?.stage === 'model_unavailable') return waiting(MODEL_UNAVAILABLE);

    const projectId = projectOf(source);
    // Omitting the project makes the host create a different project.
    if (projectId === null) return deferToSourceWake(key, job, 'source_project_unavailable');
    if (projectId === undefined || (intent && projectId !== intent.projectId)) return waiting('source_project_unconfirmed');
    const sourceModel = transcript.steps.findLast(step => isPlannerModelStep(step) &&
      MODEL_STARTED.test(step.status) && step.model?.trim())?.model.trim();
    const selector = selectorOf(source, sourceModel);
    const sourceTitle = titleOf(source);
    if (!selector || !sourceModel || effectiveModel(selector) !== effectiveModel(sourceModel)) {
      return deferToSourceWake(key, job, 'source_model_unconfirmed');
    }
    if (!sourceTitle) return waiting('source_title_unavailable');
    if (!intent) {
      const prepared = {
        opRef: job.opRef, tag: `compact-switch-${job.opRef}`, stage: 'ready', deliveryPolicy: 2,
        projectId, sourceTitle, sourceModel, model: selector,
      };
      const error = writeIntent(key, undefined, prepared);
      if (error) return error;
      return await createTarget(key, { ...job, createIntent: prepared }, source);
    }
    if (effectiveModel(sourceModel) !== effectiveModel(intent.sourceModel)) {
      return deferToSourceWake(key, job, 'source_model_changed');
    }
    if (intent.stage === 'ready' || retryDenied) {
      if (Date.now() < (intent.retryAtMs ?? 0)) return waiting('creation_rate_limited');
      return await createTarget(key, job, source);
    }
    if (intent.stage === 'model_rejected') {
      // Retry only across the proven pair and at most once.
      const alias = intent.model === FLASH_LITE_MODEL ? FLASH_LITE_SELECTOR : FLASH_LITE_MODEL;
      if (!intent.aliasTried && effectiveModel(intent.model) === FLASH_LITE_MODEL &&
        effectiveModel(sourceModel) === FLASH_LITE_MODEL) {
        const next = { ...intent, stage: 'ready', model: alias, aliasTried: true };
        const error = writeIntent(key, intent, next);
        if (error) return error;
        return await createTarget(key, { ...job, createIntent: next }, source);
      }
      return deferToSourceWake(key, job, MODEL_UNAVAILABLE);
    }
    return waiting('creation_unconfirmed');
  } catch (error) {
    return waiting(rpcReason(error, 'handover_rpc_unavailable'));
  }
}
