// Only bounded assessment fields may leave the recorder.
const activeCards = ['anchor-ab', 'word-contrast', 'phrase-focus', 'transfer-read', 'transfer-free'];
const categories = {
  currentCardId: activeCards, quality: ['ok', 'insufficient', 'unknown'],
  effort: ['easy', 'some', 'high', 'pain', 'unknown'], preference: ['A', 'B', 'same', 'unsure'],
  goalFit: ['closer', 'same', 'farther', 'unsure'], intent: ['continue', 'switch', 'repeat', 'advance', 'pause'],
};
const actions = ['choose', 'switch', 'redo', 'advance', 'transfer', 'pause'];

export function practiceCoachPayload(input) {
  if (input?.mode !== 'practice_coach' || !['round-complete', 'stuck'].includes(input.trigger)) return null;
  const provider = input.provider;
  if (provider !== undefined && !['anthropic', 'gemini'].includes(provider)) return null;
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
  return { mode: 'practice_coach', ...(provider === undefined ? {} : { provider }), trigger: input.trigger, summary, eligibleChoices: choices };
}

const coachErrors = new Set([
  'provider_unconfigured', 'provider_authentication_failed', 'provider_access_denied',
  'provider_rate_limited', 'provider_unavailable', 'invalid_coach_decision',
  'rate_limited', 'coach_quota_reached', 'local_guidance_required',
]);

// Amplify can wrap the Lambda body as a JSON string. Send only the short known error to the recorder.
export function practiceCoachError(error) {
  const body = error?.responseBody ?? error?.originalError?.response?.body ?? error?.response?.body ?? error;
  let parsed = body;
  if (typeof body === 'string' && body.length <= 2048) {
    try { parsed = JSON.parse(body); } catch { parsed = null; }
  }
  if (coachErrors.has(parsed?.error)) return parsed.error;
  const status = error?.statusCode ?? error?.originalError?.response?.statusCode ?? error?.response?.statusCode;
  if (status === 401 || error?.name === 'AuthenticationError') return 'sign-in-required';
  if (status === 429) return 'rate_limited';
  return 'unavailable';
}

export function practiceCoachReply(result, request) {
  if (!result?.success) return { error: practiceCoachError(result) };
  const choice = request.eligibleChoices.find(pair => pair.action === result.decision?.action &&
    pair.cardId === result.decision?.cardId);
  if (!choice) return { error: 'invalid_coach_decision' };
  if (result.provider !== request.provider || !['anthropic', 'gemini'].includes(result.provider) ||
      typeof result.model !== 'string' || !/^[a-z0-9][a-z0-9._:/-]{0,119}$/i.test(result.model)) {
    return { error: 'provider_mismatch' };
  }
  return { decision: choice, provider: result.provider, model: result.model };
}
