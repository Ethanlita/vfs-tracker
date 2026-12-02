import { describe, it, expect } from 'vitest';
import { practiceCoachCatalog, practiceCoachFailure, practiceCoachError, practiceCoachPayload, practiceCoachReply } from '../../../src/utils/practiceCoachBridge.js';

const summary = {
  currentCardId: 'anchor-ab', quality: 'ok', effort: 'easy', preference: 'B',
  goalFit: 'closer', intent: 'continue', completedRounds: 1,
  evidence: { targetId: 'di4', clips: ['A', 'B'], pitchDirection: 'uncalibrated', deltaSt: 1.5 },
};
const selection = { action: 'transfer', cardId: 'transfer-read' };
const round = { mode: 'practice_coach', trigger: 'round-complete', summary, eligibleChoices: [selection] };

describe('practice recorder and signed API boundary', () => {
  it('sends only the same-word summary and permitted action fields', () => {
    const extras = { ...round, profile: 'private', summary: {
      ...summary, audio: new Uint8Array([1, 2]), notes: 'private',
      evidence: { ...summary.evidence, file: 'recording.wav' },
    }, eligibleChoices: [{ ...selection, other: 'private' }] };
    expect(practiceCoachPayload(extras)).toEqual(round);
  });

  it('never sends a playback or slider event or measurements outside the contract', () => {
    expect(practiceCoachPayload({ ...round, trigger: 'play-A' })).toBeNull();
    for (const evidence of [{ ...summary.evidence, targetId: 'unknown' },
      { ...summary.evidence, clips: ['A', 'C'] }, { ...summary.evidence, deltaSt: Infinity }]) {
      expect(practiceCoachPayload({ ...round, summary: { ...summary, evidence } })).toBeNull();
    }
  });

  it('forwards only explicit supported providers and verified model attribution', () => {
    const request = { ...round, provider: 'anthropic' };
    const good = { success: true, provider: 'anthropic', model: 'claude-test-model', decision: selection };
    expect(practiceCoachPayload(request)).toEqual(request);
    expect(practiceCoachPayload({ ...round, provider: 'outside' })).toBeNull();
    expect(practiceCoachPayload({ ...round, summary: { ...summary, quality: 'private-note' } })).toBeNull();
    expect(practiceCoachPayload({ ...round, eligibleChoices: [{ action: 'redo', cardId: 'private-id' }] })).toBeNull();
    expect(practiceCoachReply(good, request)).toEqual({
      provider: 'anthropic', model: 'claude-test-model', decision: selection
    });
    for (const change of [{ provider: undefined }, { provider: 'gemini' }, { model: 'bad model!' }]) {
      expect(practiceCoachReply({ ...good, ...change }, request)).toEqual({ error: 'provider_mismatch' });
    }
    expect(practiceCoachReply({ ...good, decision: { action: 'free', cardId: 'not-allowed' } }, request))
      .toEqual({ error: 'invalid_coach_decision' });
  });

  it('keeps only normalized upstream error codes across the frame boundary', () => {
    expect(practiceCoachError({ originalError: { response: { body: '{"error":"provider_unconfigured"}' } } }))
      .toBe('provider_unconfigured');
    expect(practiceCoachError({ success: false, error: 'provider_rate_limited' })).toBe('provider_rate_limited');
    expect(practiceCoachError({ statusCode: 401 })).toBe('sign-in-required');
    expect(practiceCoachError({ details: { body: { error: 'provider_unconfigured' } }, message: 'private' }))
      .toBe('unavailable');
  });

  it.each(['gpt-6.1-terra', 'gpt-6.2-sol'])('preserves versioned OpenAI model %s from catalog to request', id => {
    const row = { id, modelId: id, label: id, provider: 'openai', multiplier: 4, available: true };
    const catalog = practiceCoachCatalog({success: true, models: [row], defaultModelId: id});
    expect(catalog.models).toEqual([row]);
    const priced = { ...round, provider: 'openai', modelId: id, expectedPoints: 4,
      requestId: 'f1b004ac-5be1-46a1-8f10-e0a41edf1a8e' };
    expect(practiceCoachPayload(priced)).toEqual(priced);
  });

  it('retains exactly the quoted model, point price and original request UUID', () => {
    const priced = { ...round, provider: 'openai', modelId: 'gpt-6-luna', expectedPoints: 1,
      requestId: 'f1b004ac-5be1-46a1-8f10-e0a41edf1a8e' };
    expect(practiceCoachPayload(priced)).toEqual(priced);
    for (const change of [{ requestId: 'bad' }, { modelId: 'arbitrary value' }, { expectedPoints: 0 }]) {
      expect(practiceCoachPayload({ ...priced, ...change })).toBeNull();
    }
    const quota = { limit: 15, remaining: 13, used: 2, nextResetAt: null };
    const response = { success: true, provider: 'openai', modelId: 'gpt-6-luna',
      model: 'gpt-6-luna-2026-12-01', quota, decision: selection };
    expect(practiceCoachReply(response, priced)).toMatchObject({ modelId: 'gpt-6-luna', quota });
    expect(practiceCoachReply({ ...response, modelId: 'other' }, priced)).toEqual({ error: 'provider_mismatch', quota });
    const failure = { originalError: { response: { body: JSON.stringify({ error: 'coach_price_changed', quota }) } } };
    expect(practiceCoachFailure(failure)).toEqual({ error: 'coach_price_changed', quota });
  });

  it('keeps unconfigured models visible and leaves a missing quota unknown', () => {
    const unavailable = { id: 'claude-haiku', label: 'Claude Haiku', provider: 'anthropic', modelId: 'claude-haiku-5-5',
      multiplier: 1, available: false, reason: 'provider_unconfigured' };
    const catalog = practiceCoachCatalog({ success: true, models: [{ ...unavailable, secret: 'must never reach the iframe' }],
      defaultModelId: 'claude-haiku', quota: null });
    expect(catalog.models).toEqual([unavailable]);
    expect(catalog.quota).toBeNull();
    expect(practiceCoachCatalog({ success: false })).toBeNull();
  });
});

describe('one-round practice feedback boundary', () => {
  const request = { mode: 'practice_feedback', provider: 'gemini', modelId: 'gemini-4-hydrogen',
    requestId: 'c523540e-7b30-4633-b33b-a5678586ecb2', expectedPoints: 4, source: 'measured',
    goal: 'clarity', target: 'di4', preference: 'unsure', effort: 'easy',
    metrics: { pitchDeltaSt: null, levelDeltaDb: -18 }, audioConsent: false };

  function wav({ samples = 1280, rate = 16000, channels = 1, chunk = 'data' } = {}) {
    const bytes = new Uint8Array(44 + samples * 2);
    const view = new DataView(bytes.buffer);
    const text = (offset, s) => bytes.set([...s].map(ch => ch.charCodeAt(0)), offset);
    text(0, 'RIFF'); text(8, 'WAVEfmt '); text(36, chunk);
    view.setUint32(4, bytes.length - 8, true); view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); view.setUint16(22, channels, true); view.setUint32(24, rate, true);
    view.setUint32(28, rate * channels * 2, true); view.setUint16(32, channels * 2, true);
    view.setUint16(34, 16, true); view.setUint32(40, samples * 2, true);
    return btoa(Array.from(bytes, n => String.fromCharCode(n)).join(''));
  }

  it('projects same-word numeric evidence and never attaches audio to measurements', () => {
    expect(practiceCoachPayload({ ...request, rawAudio: 'not allowed', metrics: { ...request.metrics, private: 42 } }))
      .toEqual(request);
    for (const change of [{ clips: { A: wav(), B: wav() } }, { audioConsent: true }, { target: 'arbitrary-word' },
      { requestId: 'missing' }, { expectedPoints: 0 }, { metrics: { pitchDeltaSt: null, levelDeltaDb: null } },
      { metrics: { pitchDeltaSt: Infinity, levelDeltaDb: 2 } }]) {
      expect(practiceCoachPayload({ ...request, ...change })).toBeNull();
    }
  });

  it.each(['di4', 'ni3', 'address-di4'])('retains target %s without collapsing a transfer sentence into the anchor', target => {
    expect(practiceCoachPayload({ ...request, target })?.target).toBe(target);
  });

  it('accepts only two consented short mono PCM16 WAVs for a Gemini model', () => {
    const audio = { ...request, source: 'listening', audioConsent: true, clips: { A: wav(), B: wav({ samples: 48000 }) } };
    expect(practiceCoachPayload(audio)).toEqual(audio);
    for (const change of [{ provider: 'openai' }, { modelId: 'claude-haiku' }, { audioConsent: false }]) {
      expect(practiceCoachPayload({ ...audio, ...change })).toBeNull();
    }
    for (const A of [wav({ samples: 1279 }), wav({ samples: 48001 }), wav({ channels: 2 }),
      wav({ rate: 8000 }), wav({ chunk: 'JUNK' }), audio.clips.A.slice(0, -4), audio.clips.A.replace('A', '/') + '!']) {
      expect(practiceCoachPayload({ ...audio, clips: { ...audio.clips, A } })).toBeNull();
    }
    expect(practiceCoachPayload({ ...audio, clips: { A: audio.clips.A } })).toBeNull();
  });

  it('requires the requested technique and supplier before forwarding plain feedback and the verified balance', () => {
    const feedback = { observation: 'A 的目标字较轻。', tryNext: '再轻松读一次。', check: '回听你更喜欢哪遍。' };
    const result = { success: true, provider: 'gemini', modelId: request.modelId, model: request.modelId,
      source: 'measured', feedback: { ...feedback, private: 'drop' }, raw: 'drop' };
    expect(practiceCoachReply(result, request)).toEqual({ provider: 'gemini', model: request.modelId,
      modelId: request.modelId, source: 'measured', feedback });
    expect(practiceCoachReply({ ...result, source: 'listening' }, request)).toEqual({ error: 'invalid_feedback_result' });
    expect(practiceCoachReply({ ...result, modelId: 'other-model' }, request)).toEqual({ error: 'provider_mismatch' });
    for (const tryNext of [null, ' ', '<b>raw</b>', 'x'.repeat(241)]) {
      expect(practiceCoachReply({ ...result, feedback: { ...feedback, tryNext } }, request)).toEqual({ error: 'invalid_feedback_result' });
    }
  });
});
