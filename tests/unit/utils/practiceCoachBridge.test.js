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
