import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PRACTICE_MODEL_ID, getPracticeModelCatalog, resolvePracticeModel, validatePracticeModelMultipliers,
} from '../../lambda-functions/gemini-proxy/practiceModels.mjs';

describe('practice model catalog', () => {
  it('resolves only explicit product IDs to direct provider models and positive server-owned points', () => {
    const catalog = getPracticeModelCatalog();
    expect(catalog.verifiedAt).toBe('2026-12-01');
    expect(catalog.defaultModelId).toBe(DEFAULT_PRACTICE_MODEL_ID);
    expect(catalog.models.every(m => !m.available && m.reason === 'provider_unconfigured')).toBe(true);
    const rows = Object.fromEntries(catalog.models.map(m => [m.id, [m.provider, m.modelId, m.multiplier]]));
    expect(rows).toEqual({
      'claude-haiku': ['anthropic', 'claude-haiku-5-5', 1],
      'claude-sonnet': ['anthropic', 'claude-sonnet-5-5', 4],
      'claude-opus': ['anthropic', 'claude-opus-5-5', 8],
      'gemini-4-hydrogen': ['gemini', 'gemini-4-hydrogen', 4],
      'gemini-4-neon': ['gemini', 'gemini-4-neon', 6],
      'gpt-6.2-sol': ['openai', 'gpt-6.2-sol', 4],
      'gpt-6.1-terra': ['openai', 'gpt-6.1-terra', 2],
      'gpt-6-luna': ['openai', 'gpt-6-luna', 1],
    });
    for (const key of ['sonnet', 'claude-haiku-5-5', 'toString', '', null, undefined]) {
      expect(resolvePracticeModel(key)).toBeNull();
    }
  });

  it('uses the same configured price for listing and reservation and retains the defaults', () => {
    const policy = { 'claude-sonnet': 3 };
    const catalog = getPracticeModelCatalog({ anthropic: true }, policy);
    const row = catalog.models.find(m => m.id === 'claude-sonnet');
    expect(row).toMatchObject({ ...resolvePracticeModel('claude-sonnet', policy), available: true, reason: null });
    expect(row.multiplier).toBe(3);
    expect(resolvePracticeModel('claude-sonnet').multiplier).toBe(4);
    for (const value of [0, -1, 1.5, 1001, '2', NaN]) {
      expect(() => validatePracticeModelMultipliers({ 'claude-haiku': value })).toThrow(RangeError);
    }
    expect(() => getPracticeModelCatalog({}, { unknown: 1 })).toThrow(RangeError);
  });

  it('can announce precisely one configured model when a single local API model is selected', () => {
    const catalog = getPracticeModelCatalog(m => m.modelId === 'claude-opus-5-5');
    expect(catalog.models.filter(m => m.available).map(m => m.id)).toEqual(['claude-opus']);
    expect(catalog.defaultModelId).toBe('claude-opus');
    expect(catalog.models.find(m => m.id === 'claude-haiku').reason).toBe('model_unavailable');
  });
});
