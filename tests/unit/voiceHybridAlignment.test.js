/** @file 本机混合字界的时钟、证据与保留字组测试。声学信号取自合成语料。 */
import { describe, expect, it } from 'vitest';
import { analyzeVoiceSample, VOICE_MATERIALS } from '../../src/utils/voiceAssistantAcoustics.js';
import { connectedReading } from '../fixtures/connected-reading.mjs';
import { measuredEvidence } from '../../src/components/VoiceAssistantSkills.js';
import { canRefineAlignment, hybridAlignment } from '../../src/utils/voiceHybridAlignment.js';

/** 合成标记模拟两个输出时钟，测试判断规则；不用于估算真人对齐误差。 */
function sample(id = 'wuxi') {
  const {pcm, rate, spans} = connectedReading(id, {indistinct:true, changingFlank:true});
  const labels = VOICE_MATERIALS.find(m => m.id === id).syllables;
  const local = analyzeVoiceSample(pcm, rate, id);
  const models = {
    charsiuWords:spans.map(([a,b],i) => [a,b,labels[i].char]),
    qwenMs:spans.flat().map(t => Math.round(t / .08) * 80),
  };
  return {local, models, pcm, rate};
}

describe('固定短句的混合字界试听', () => {
  it('独立核对频谱提示和双模型候选，并保留相邻区间及所有原始输入', () => {
    const {local, models} = sample();
    const original = JSON.stringify([local, models]);
    const result = hybridAlignment(local, models);
    expect(result.status).toBe('candidate');
    expect(result.words).toHaveLength(10);
    expect(result.decisions[1]).toBe('models');
    expect(result.words[1][1]).toBe(models.charsiuWords[2][0]);
    expect(result.decisions[7]).toBe('spectral');
    expect(result.words[8][0]).toBe(local.wordGroups[1].suggestedSplitSec);
    for (const s of local.syllables) {
      expect(result.words[s.wordIndex]).toEqual([s.startSec,s.endSec,s.char]);
    }
    expect(JSON.stringify([local, models])).toBe(original);
  });

  it.each([[800,800,800], [480,880,800], [640,720,800], [480,640,880], [480,640,640]])(
    '粗时间戳异常或相差过大时，保留相应连读组，后续字序不偏移（%i, %i, %i）', (onset, end, start) => {
      const {local, models} = sample();
      models.qwenMs[2]=onset;
      models.qwenMs[3]=end;
      models.qwenMs[4]=start;
      const result = hybridAlignment(local, models);
      expect(result.status).toBe('partial');
      expect(result.wordGroups.map(g => g.text)).toEqual(['去无']);
      expect(result.decisions[7]).toBe('spectral');
      expect(result.words.at(-1)[2]).toBe('江');
    },
  );

  it('两模型一致也需要切点两侧的原声支持', () => {
    const {local, models} = sample();
    local.voicedRegions=local.voicedRegions.filter(([a]) => a > 1.1);
    const result=hybridAlignment(local,models);
    expect(result.decisions[1]).toBe('weak');
    expect(result.words[1][2]).toBe('去无');
  });

  it('按语料字序处理其他连读位置', () => {
    const {local, models} = sample('address');
    const result=hybridAlignment(local,models);
    expect(result.words.map(w=>w[2])).toEqual([...'把地址发给我吧']);
    expect(result.decisions[4]).toBe('models');
  });

  it('缺少声学锚点时拒绝用固定稿件强配字界', () => {
    const {local, models} = sample();
    local.syllables=[];
    local.wordGroups=[];
    local.alignment={status:'unavailable',candidateBoundarySec:[]};
    expect(hybridAlignment(local,models).status).toBe('unavailable');
  });

  it('按活动声段保留漏掉的字与停顿，句尾量化仅容许半步误差', () => {
    const {local, models} = sample();
    local.syllables=[];
    local.wordGroups=[];
    local.alignment.status='unavailable';
    local.replaySegments=[{startSec:.17,endSec:1.52},{startSec:1.76,endSec:1.95},{startSec:2.06,endSec:3.08}];
    models.qwenMs[10]=models.qwenMs[11];
    const result=hybridAlignment(local,models);
    expect(result.words).toContainEqual([1.76,1.95,'我']);
    expect(result.decisions.slice(4,6)).toEqual(['pause','pause']);
    expect(result.words.at(-1)[1]).toBe(3.08);
    models.qwenMs[19]+=80;
    expect(hybridAlignment(local,models).status).toBe('unavailable');
  });

  it('拒绝错字、越界、缺槽和已校准的输入', () => {
    const {local, models} = sample();
    expect(()=>hybridAlignment(local,{...models,qwenMs:[]})).toThrow(RangeError);
    models.charsiuWords[1][2]='他';
    expect(()=>hybridAlignment(local,models)).toThrow(RangeError);
    models.charsiuWords[1]=[.5,30,'去'];
    expect(()=>hybridAlignment(local,models)).toThrow(RangeError);
    local.alignment.status='manual';
    expect(()=>hybridAlignment(local,sample().models)).toThrow(RangeError);
  });
});

describe('正式练习卡的混合测量', () => {
  it('补齐后重算逐字指标，允许单独微调和撤销，点评只分享测量', () => {
    const {pcm, rate, local, models} = sample();
    expect(canRefineAlignment(local)).toBe(true);
    const analyze = reviewedSplits => analyzeVoiceSample(pcm, rate, 'wuxi', {modelTimes:models, reviewedSplits});
    const result = analyze([]);
    expect(result.alignment).toMatchObject({status:'candidate', method:'local-hybrid-v1'});
    expect(result.syllables.map(s => s.char)).toEqual([...'他去无锡市我到黑龙江']);
    expect(result.summary).toEqual(local.summary);
    expect(canRefineAlignment(result)).toBe(false);
    const pair = result.alignment.hybrid.pairs.find(g => g.wordIndex === 7);
    const timeSec = pair.suggestedSplitSec + .01;
    const edited = analyze([{wordIndex:7, timeSec}]);
    expect(edited.syllables[7].endSec).toBeCloseTo(timeSec);
    expect(edited.syllables[8].startSec).toBeCloseTo(timeSec);
    expect(edited.syllables[9]).toEqual(result.syllables[9]);
    expect(analyze([]).syllables).toEqual(result.syllables);
    expect(() => analyze([{wordIndex:7, timeSec:pair.endSec}])).toThrow(RangeError);
    const values = measuredEvidence(result, VOICE_MATERIALS.find(m => m.id === 'wuxi'));
    expect(values.syllables).toHaveLength(10);
    expect(JSON.stringify(values)).not.toMatch(/hybrid|modelTimes|qwenMs|charsiuWords|voicedRegions/);
  });

  it('模型有分歧时只分享可定位的字，保留原字序，已校准的录音优先', () => {
    const {pcm, rate, local, models} = sample();
    models.qwenMs[3] = models.qwenMs[2];
    const result = analyzeVoiceSample(pcm, rate, 'wuxi', {modelTimes:models});
    expect(result.wordGroups.map(g => g.text)).toEqual(['去无']);
    const values = measuredEvidence(result, VOICE_MATERIALS.find(m => m.id === 'wuxi'));
    expect(values.syllables.map(s => s.wordIndex)).toEqual([0,3,4,5,6,7,8,9]);
    expect(canRefineAlignment(result)).toBe(false);
    expect(canRefineAlignment({...local, durationSec:31})).toBe(false);
    expect(canRefineAlignment({...local, materialId:'free'})).toBe(false);
    for (const change of [{status:'manual'}, {status:'candidate'}, {referenceStatus:'matched'},
      {reviewedSplits:[{wordIndex:1,timeSec:1}]}, {status:'unavailable',candidateBoundarySec:[1]}]) {
      expect(canRefineAlignment({...local,alignment:{...local.alignment,...change}})).toBe(false);
    }
    const manualBounds = models.charsiuWords.map(([start,end]) => [start,end]);
    const manual = analyzeVoiceSample(pcm, rate, 'wuxi', {manualBounds, modelTimes:models});
    expect(manual.alignment.status).toBe('manual');
    expect(manual.alignment.hybrid).toBeUndefined();
  });
});
