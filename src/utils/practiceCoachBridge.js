// Only bounded assessment fields may leave the recorder.
const activeCards = ['anchor-ab', 'word-contrast', 'phrase-focus', 'transfer-read', 'transfer-free'];
const categories = {
  currentCardId: activeCards, quality: ['ok', 'insufficient', 'unknown'],
  effort: ['easy', 'some', 'high', 'pain', 'unknown'], preference: ['A', 'B', 'same', 'unsure'],
  goalFit: ['closer', 'same', 'farther', 'unsure'], intent: ['continue', 'switch', 'repeat', 'advance', 'pause'],
};
const providers = ['anthropic', 'gemini', 'openai'];
const modelKey = value => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,79}$/.test(value);
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const actions = ['choose', 'switch', 'redo', 'advance', 'transfer', 'pause'];

export function practiceCoachPayload(input) {
  if (input?.mode !== 'practice_coach' || !['round-complete', 'stuck'].includes(input.trigger)) return null;
  const provider = input.provider;
  if (provider !== undefined && !providers.includes(provider)) return null;
  const specified = input.modelId !== undefined || input.requestId !== undefined || input.expectedPoints !== undefined;
  if (specified && (!provider || !modelKey(input.modelId) || !uuid(input.requestId) ||
    !Number.isInteger(input.expectedPoints) || input.expectedPoints < 1 || input.expectedPoints > 1000)) return null;
  const raw = input.summary;
  if (!raw || !Object.entries(categories).every(([key, values]) => values.includes(raw[key]))) return null;
  if (!Number.isSafeInteger(raw.completedRounds) || raw.completedRounds < 0 || raw.completedRounds > 99) return null;
  if (!Array.isArray(input.eligibleChoices) || !input.eligibleChoices.length || input.eligibleChoices.length > 16) return null;
  const choices = [];
  for (const pair of input.eligibleChoices) {
    if (!actions.includes(pair?.action) ||
        (pair.action === 'pause' ? pair.cardId !== 'rest' : !activeCards.includes(pair.cardId))) return null;
    choices.push({ action: pair.action, cardId: pair.cardId });
  }
  const summary = Object.fromEntries(Object.keys(categories).map(key => [key, raw[key]]));
  summary.completedRounds = raw.completedRounds;
  const ev = raw.evidence;
  if (ev != null) {
    if (raw.quality !== 'ok' || ev.targetId !== 'di4' || !Array.isArray(ev.clips) || ev.clips.length !== 2 ||
        ev.clips[0] !== 'A' || ev.clips[1] !== 'B' ||
        !['higher', 'lower', 'similar', 'uncalibrated', 'unknown'].includes(ev.pitchDirection)) return null;
    if (ev.deltaSt !== null && (!Number.isFinite(ev.deltaSt) || Math.abs(ev.deltaSt) > 12 ||
        !Number.isInteger(ev.deltaSt * 2))) return null;
    summary.evidence = { targetId: 'di4', clips: ['A', 'B'], pitchDirection: ev.pitchDirection, deltaSt: ev.deltaSt };
  }
  return { mode: 'practice_coach', ...(provider === undefined ? {} : { provider }), ...(specified ? { modelId: input.modelId, requestId: input.requestId, expectedPoints: input.expectedPoints } : {}),
    trigger: input.trigger, summary, eligibleChoices: choices };
}

const coachErrors = new Set([
  'provider_unconfigured', 'provider_authentication_failed', 'provider_access_denied',
  'provider_rate_limited', 'provider_request_rejected', 'provider_timeout', 'provider_model_mismatch', 'provider_unavailable', 'invalid_coach_decision',
  'rate_limited', 'coach_quota_reached', 'local_guidance_required', 'coach_price_changed',
  'coach_request_in_progress', 'coach_request_completed', 'coach_request_conflict', 'model_unavailable',
  'model_disabled', 'insufficient_points', 'coach_quota_exceeded', 'coach_request_unknown',
  'provider_model_unavailable',
]);

// Amplify can wrap the Lambda body as a JSON string. Send only the short known error to the recorder.
function responseBody(error) {
  const body = error?.responseBody ?? error?.originalError?.response?.body ?? error?.response?.body ?? error;
  let parsed = body;
  if (typeof body === 'string' && body.length <= 2048) {
    try { parsed = JSON.parse(body); } catch { parsed = null; }
  }
  return parsed;
}

export function practiceCoachError(error) {
  const parsed = responseBody(error);
  if (coachErrors.has(parsed?.error)) return parsed.error;
  const status = error?.statusCode ?? error?.originalError?.response?.statusCode ?? error?.response?.statusCode;
  if (status === 401 || error?.name === 'AuthenticationError') return 'sign-in-required';
  if (status === 429) return 'rate_limited';
  return 'unavailable';
}

// Explicitly project the server fields before crossing into the recorder iframe.
function quotaFields(quota) {
  if (!quota || !['limit', 'used', 'remaining'].every(k => Number.isSafeInteger(quota[k]) && quota[k] >= 0) ||
    quota.remaining > quota.limit || !(quota.nextResetAt === null ||
    (typeof quota.nextResetAt === 'string' && quota.nextResetAt.length <= 40 && Number.isFinite(Date.parse(quota.nextResetAt))))) return null;
  const { limit, used, remaining, nextResetAt } = quota;
  return { limit, used, remaining, nextResetAt };
}

export function practiceCoachCatalog(result) {
  if (!result?.success || !Array.isArray(result.models)) return null;
  const models = result.models.slice(0, 50).filter(m => m && modelKey(m.id) && providers.includes(m.provider))
    .map(({ id, label, provider, modelId, multiplier, available, reason, verified }) =>
      ({ id, label, provider, modelId, multiplier, available, reason, ...(verified === false ? { verified: false } : {}) }));
  return { models, defaultModelId: result.defaultModelId, verifiedAt: result.verifiedAt,
    quota: quotaFields(result.quota) };
}

export function practiceCoachFailure(error) {
  const quota = quotaFields(responseBody(error)?.quota);
  return { error: practiceCoachError(error), ...(quota ? { quota } : {}) };
}

export function practiceCoachReply(result, request) {
  if (!result?.success) return practiceCoachFailure(result);
  const quota = quotaFields(result.quota);
  const detail = quota ? { quota } : {};
  const choice = request.eligibleChoices.find(pair => pair.action === result.decision?.action &&
    pair.cardId === result.decision?.cardId);
  if (!choice) return { error: 'invalid_coach_decision', ...detail };
  if (result.provider !== request.provider || !providers.includes(result.provider) ||
      (request.modelId !== undefined && result.modelId !== request.modelId) ||
      typeof result.model !== 'string' || !/^[a-z0-9][a-z0-9._:/-]{0,119}$/i.test(result.model)) {
    return { error: 'provider_mismatch', ...detail };
  }
  return { decision: choice, provider: result.provider, model: result.model,
    ...(modelKey(result.modelId) ? { modelId: result.modelId } : {}), ...detail };
}
