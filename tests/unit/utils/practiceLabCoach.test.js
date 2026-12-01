import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(new URL('../../../public/practice-lab/coach.js', import.meta.url), 'utf8');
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
      return { success: true, decision: direct };
    });
    const result = await coach.decideWithAI(ready, { ...round, consent: true, requestDecision: model });
    expect(model).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ...direct, source: 'ai', sample: '把地址发给我吧' });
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
});
