import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync('public/practice-lab/coach.js', 'utf8');
const window = {};
runInNewContext(source, { window });
const coach = window.VFSCoach;
const round = { trigger: 'round-complete' };
const ready = {
  cardId: 'anchor-ab', quality: 'ok', effort: 'easy', preference: 'B',
  goalFit: 'closer', intent: 'continue', completedRounds: 1
};
const direct = { action: 'transfer', cardId: 'transfer-read' };

describe('普通话练习教练选卡', () => {
  it('从第一轮原句直接采用模型选中的迁移卡，并保留重录和换练法', async () => {
    const model = vi.fn(async (payload) => {
      expect(payload.eligibleChoices).toContainEqual(direct);
      expect(payload.eligibleChoices).toContainEqual({ action: 'redo', cardId: 'anchor-ab' });
      expect(payload.eligibleChoices).toContainEqual({ action: 'switch', cardId: 'word-contrast' });
      return { success: true, provider: 'anthropic', model: 'claude-test-model', decision: direct };
    });
    const result = await coach.decideWithAI(ready, { ...round, consent: true, provider: 'anthropic', requestDecision: model });
    expect(model).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ...direct, provider: 'anthropic', model: 'claude-test-model', source: 'ai', sample: '把地址发给我吧' });
  });

  it.each(['anchor-ab', 'word-contrast', 'phrase-focus'])('允许本地规则和手动导入从 %s 直接迁移', (cardId) => {
    const state = { ...ready, cardId };
    expect(coach.decide(state, round)).toMatchObject({ ...direct, source: 'rules' });
    expect(coach.makeManualPrompt(state, round)).toContain('transfer / transfer-read');
    expect(coach.applyManualDecision(state, JSON.stringify(direct), round)).toMatchObject({
      ...direct, source: 'manual'
    });
  });

  it('固定对照保持原有第一步，质量不足与高用力不会触发在线选卡', async () => {
    const model = vi.fn();
    const options = { ...round, consent: true, requestDecision: model };
    const fixed = await coach.decideWithAI(ready, { ...options, mode: 'fixed' });
    expect(fixed).toMatchObject({ action: 'choose', cardId: 'word-contrast', source: 'fixed' });
    const lowQuality = await coach.decideWithAI({ ...ready, quality: 'insufficient' }, options);
    expect(lowQuality).toMatchObject({ action: 'redo', source: 'rules' });
    const highEffort = await coach.decideWithAI({ ...ready, effort: 'high' }, options);
    expect(highEffort).toMatchObject({ action: 'pause', cardId: 'rest' });
    expect(model).not.toHaveBeenCalled();
  });

  it('用户卡住时从轻哼改用不同的日常开口，也可自行重试', () => {
    const state = { ...ready, cardId: 'word-contrast' };
    const options = { trigger: 'stuck' };
    const result = coach.decide(state, options);
    expect(result).toMatchObject({ action: 'switch', cardId: 'phrase-focus' });
    expect(result.instruction).toContain('衣服');
    expect(result.alternatives).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'redo', cardId: 'word-contrast' })
    ]));
    expect(coach.applyManualDecision(state, JSON.stringify(direct), options)).toBeNull();
  });

  it('requires consent and an exact provider match before reporting a Claude card', async () => {
    const mock = vi.fn(async () => ({ provider: 'gemini', model: 'gemini-test', decision: direct }));
    const options = { ...round, provider: 'anthropic', requestDecision: mock };
    expect((await coach.decideWithAI(ready, options)).source).toBe('rules');
    expect(mock).not.toHaveBeenCalled();
    const mismatch = await coach.decideWithAI(ready, { ...options, consent: true });
    expect(mismatch).toMatchObject({ source: 'rules', status: 'invalid' });
    expect(mock.mock.calls[0][0].provider).toBe('anthropic');
    const error = await coach.decideWithAI(ready, {
      ...options, consent: true, requestDecision: () => ({ error: 'provider_unconfigured' })
    });
    expect(error.statusLabel).toContain('还没有配置 Claude');
    expect(error.source).toBe('rules');
    expect(coach.applyManualDecision(ready, JSON.stringify(direct), round).source).toBe('manual');
  });

  it.each([
    ['anthropic', 'claude-haiku', 'claude-haiku-5-5', 1],
    ['openai', 'gpt-6-luna', 'gpt-6-luna', 3],
    ['gemini', 'gemini-4-hydrogen', 'gemini-4-hydrogen', 2],
  ])('keeps the authorized model, price and request identifier when calling %s', async (provider, modelId, model, expectedPoints) => {
    const requestId = '32df48bc-5774-4c86-84d9-83dc420cfe3c';
    const quota = { limit: 12, used: expectedPoints, remaining: 12 - expectedPoints, nextResetAt: null };
    const adapter = vi.fn(async () => ({ success: true, provider, modelId, model, quota, decision: direct }));
    const options = { ...round, consent: true, provider, modelId, requestId, expectedPoints, requestDecision: adapter };
    await coach.decideWithAI(ready, { ...options, consent: false });
    expect(adapter).not.toHaveBeenCalled();
    const result = await coach.decideWithAI(ready, options);
    expect(adapter).toHaveBeenCalledTimes(1);
    expect(adapter.mock.calls[0][0]).toMatchObject({ mode: 'practice_coach', provider, modelId, requestId, expectedPoints });
    expect(result).toMatchObject({ ...direct, source: 'ai', model, provider, quota });
  });

  it('discards the response when the provider selected a different product model', async () => {
    const options = {
      ...round, consent: true, provider: 'openai', modelId: 'gpt-6-luna', expectedPoints: 3,
      requestId: '32df48bc-5774-4c86-84d9-83dc420cfe3c'
    };
    for (const responseId of [undefined, 'different-product-id']) {
      const result = await coach.decideWithAI(ready, { ...options, requestDecision: async () => ({
        success: true, provider: 'openai', modelId: responseId, model: 'gpt-6-luna', decision: direct
      }) });
      expect(result.source).toBe('rules');
    }
  });
});
