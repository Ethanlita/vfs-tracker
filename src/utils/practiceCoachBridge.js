// Only these short measurements and categorical choices may leave the local recorder.
const categories = ['currentCardId', 'quality', 'effort', 'preference', 'goalFit', 'intent'];
const tag = value => typeof value === 'string' && /^[a-z0-9_-]{1,40}$/i.test(value);

export function practiceCoachPayload(input) {
  if (input?.mode !== 'practice_coach' || !['round-complete', 'stuck'].includes(input.trigger)) return null;
  const raw = input.summary;
  if (!raw || !categories.every(key => tag(raw[key]))) return null;
  if (!Number.isSafeInteger(raw.completedRounds) || raw.completedRounds < 0 || raw.completedRounds > 999) return null;
  if (!Array.isArray(input.eligibleChoices) || !input.eligibleChoices.length || input.eligibleChoices.length > 20) return null;
  const choices = [];
  for (const pair of input.eligibleChoices) {
    if (!tag(pair?.action) || !tag(pair?.cardId)) return null;
    choices.push({ action: pair.action, cardId: pair.cardId });
  }
  const summary = Object.fromEntries(categories.map(key => [key, raw[key]]));
  summary.completedRounds = raw.completedRounds;
  const ev = raw.evidence;
  if (ev != null) {
    if (ev.targetId !== 'di4' || !Array.isArray(ev.clips) || ev.clips.length !== 2 ||
        ev.clips[0] !== 'A' || ev.clips[1] !== 'B' ||
        !['higher', 'lower', 'similar', 'uncalibrated', 'unknown'].includes(ev.pitchDirection)) return null;
    if (ev.deltaSt !== null && (!Number.isFinite(ev.deltaSt) || Math.abs(ev.deltaSt) > 12 ||
        !Number.isInteger(ev.deltaSt * 2))) return null;
    summary.evidence = { targetId: 'di4', clips: ['A', 'B'], pitchDirection: ev.pitchDirection, deltaSt: ev.deltaSt };
  }
  return { mode: 'practice_coach', trigger: input.trigger, summary, eligibleChoices: choices };
}
