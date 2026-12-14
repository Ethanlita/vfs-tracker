import { describe, expect, it } from 'vitest';
import { measuredEvidence, reviewableTake, voiceSupportedTake } from '../../src/components/VoiceAssistantSkills.js';
import { connectedReading } from '../fixtures/connected-reading.mjs';
import { rehearsalWave } from '../browser/voice-assistant-preview/rehearsal-wave.mjs';
import { previewObservation } from '../browser/voice-assistant-preview/preview-observation.mjs';
import { listeningDirections, MAX_REPLAY_SEGMENTS } from '../../lambda-functions/gemini-proxy/assistantListening.mjs';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { ACOUSTIC_VERSION, VOICE_MATERIALS, analyzeVoiceSample } from '../../src/utils/voiceAssistantAcoustics.js';

function pulses(rate, spans) {
 const pcm = new Float32Array(Math.ceil((spans.at(-1)[1] + 0.08) * rate));
 for (const [a,b,hz] of spans) for (let i=Math.round(a*rate);i<Math.round(b*rate);i++) {
   const t=i/rate-a;
   const env=Math.min(1,t/0.025,(b-i/rate)/0.025);
   pcm[i]=env*(0.2*Math.sin(2*Math.PI*hz*t)+0.04*Math.sin(4*Math.PI*hz*t));
 }
 return pcm;
}
function syntheticVowel(f0, formants, seconds = 0.45, rate = 16000) {
  const n = Math.round(seconds * rate);
  const samples = new Float32Array(n);
  let amplitude = 0;
  for (let h = 1; h * f0 < rate / 2 - 100; h++) {
    const hz = h * f0;
    let gain = 1 / (h * h);
    for (const [freq, bw] of formants) {
      const d = 1 - (hz / freq) ** 2;
      gain /= Math.sqrt(d * d + (hz * bw / (freq * freq)) ** 2);
    }
    for (let i = 0; i < n; i++) samples[i] += gain * Math.sin(2 * Math.PI * hz * i / rate);
  }
  for (const value of samples) amplitude = Math.max(amplitude, Math.abs(value));
  for (let i = 0; i < n; i++) samples[i] *= 0.40 / amplitude;
  return samples;
}

function storedSentence() {
  const world = { window: {} };
  runInNewContext(readFileSync('public/practice-lab/listening-demo.js', 'utf8'), world);
  const take = world.window.VFSListeningDemo.takes.B;
  const wave = Buffer.from(take.src.split(',')[1], 'base64');
  const rate = wave.readUInt32LE(24);
  for (let pos = 12; pos + 8 <= wave.length;) {
    const name = wave.toString('ascii', pos, pos + 4);
    const bytes = wave.readUInt32LE(pos + 4);
    if (name === 'data') {
      const len = Math.min(bytes, wave.length - pos - 8) / 2;
      return { rate, pcm: Float32Array.from({ length: len }, (_, i) => wave.readInt16LE(pos + 8 + 2*i) / 32768) };
    }
    pos += 8 + bytes + bytes % 2;
  }
  throw Error('Expected mono PCM16 WAVE data');
}

describe('local fixed-material voice measurements', () => {
  it('aligns ten unequal-pitch synthesized syllables on the audio clock', () => {
    const intervals = Array.from({ length: 10 }, (_, i) => [0.1 + i * 0.21, 0.25 + i * 0.21, 155 + 7*i]);
    const r = analyzeVoiceSample(pulses(16000, intervals), 16000, 'wuxi');
    expect(r.algorithmVersion).toBe(ACOUSTIC_VERSION);
    expect(r.alignment).toMatchObject({ status: 'candidate', recognizedText: false });
    expect(r.syllables.map(s => s.char).join('')).toBe('他去无锡市我到黑龙江');
    r.syllables.forEach((s, i) => {
      expect(Math.abs(s.startSec - intervals[i][0])).toBeLessThan(0.026);
      expect(Math.abs(s.endSec - intervals[i][1])).toBeLessThan(0.026);
      expect(Math.abs(s.medianF0Hz - intervals[i][2])).toBeLessThan(2);
      expect(s.f0ContourHz).toHaveLength(5);
    });
  });


  describe('回听并确认一处连读字界', () => {
    const material = VOICE_MATERIALS.find(m=>m.id==='wuxi');
    const {pcm,rate,spans} = connectedReading(material.id,{indistinct:true,changingFlank:true});
    const analyze = (options={})=>analyzeVoiceSample(pcm,rate,material.id,options);
    it('把唯一的弱转折留在本机试听，不增加可分享的字数或候选边界数', () => {
      const result = analyze(), evidence=measuredEvidence(result,material);
      const [first,second] = result.wordGroups;
      expect(first.text).toBe('去无');
      expect(first.suggestedSplitSec).toBeUndefined();
      expect(second.text).toBe('黑龙');
      expect(Math.abs(second.suggestedSplitSec-spans[8][0])).toBeLessThan(.02);
      expect(result.alignment.candidateBoundarySec).not.toContain(second.suggestedSplitSec);
      expect(evidence.syllables.map(w=>w.wordIndex)).toEqual([0,3,4,5,6,9]);
      expect(JSON.stringify(evidence)).not.toMatch(/suggestedSplitSec|reviewedSplits/);
    });
    it('录音相对于分析帧轻微平移时仍保留两组和六个独立字',()=>{
      for (let delay=0; delay<10; delay++) {
        const offset=rate*delay/1000, shifted=new Float32Array(pcm.length+offset);
        shifted.set(pcm,offset);
        const r=analyzeVoiceSample(shifted,rate,material.id);
        expect(r.wordGroups.map(g=>g.text)).toEqual(['去无','黑龙']);
        expect(r.syllables.map(w=>w.wordIndex)).toEqual([0,3,4,5,6,9]);
        expect(r.wordGroups[0].suggestedSplitSec).toBeUndefined();
        const t=r.wordGroups[1].suggestedSplitSec;
        if (t !== undefined) expect(Math.abs(t-delay/1000-spans[8][0])).toBeLessThan(.025);
      }
    });
    it('两处不同的局部转折仍然保留为整组，旁边的字可定位', () => {
      const take=connectedReading(material.id,{indistinct:true,competingPeaks:true});
      const r=analyzeVoiceSample(take.pcm,take.rate,material.id);
      expect(r.wordGroups.map(g=>[g.text,g.suggestedSplitSec])).toEqual([['去无',undefined],['黑龙',undefined]]);
      expect(r.syllables.map(w=>w.wordIndex)).toEqual([0,3,4,5,6,9]);
    });
    it('单处确认、调整与撤销只影响所选组；可依次确认两个组', () => {
      const original=analyze(), t=(Math.round(spans[8][0]*1000)-2)/1000, split={wordIndex:7,timeSec:t};
      const accepted=analyze({reviewedSplits:[split]});
      expect(accepted.alignment).toMatchObject({status:'partial',reviewedSplits:[split]});
      expect(accepted.wordGroups).toEqual(original.wordGroups.slice(0,1));
      expect(accepted.syllables.filter(w=>![7,8].includes(w.wordIndex))).toEqual(original.syllables);
      const pair=measuredEvidence(accepted,material).syllables.filter(w=>[7,8].includes(w.wordIndex));
      expect(pair.map(w=>[w.startSec,w.endSec])).toEqual([[original.wordGroups[1].startSec,t],[t,original.wordGroups[1].endSec]]);
      const adjusted=analyze({reviewedSplits:[{wordIndex:7,timeSec:t+.001}]});
      expect(adjusted.syllables.find(w=>w.wordIndex===8).startSec).toBeCloseTo(t+.001,5);
      const complete=analyze({reviewedSplits:[split,{wordIndex:1,timeSec:spans[2][0]}]});
      expect(complete.alignment.status).toBe('candidate');
      expect(complete.wordGroups).toBeUndefined();
      expect(measuredEvidence(complete,material).syllables).toHaveLength(10);
      expect(analyze({reviewedSplits:[]})).toEqual(original);
    });
    it.each([[{wordIndex:0,timeSec:.12}],[{wordIndex:7,timeSec:-1}],[{wordIndex:7,timeSec:NaN}],
      [{wordIndex:1,timeSec:1},{wordIndex:1,timeSec:1}], [{wordIndex:7,timeSec:spans[7][0]+1e-8}], [null]])('拒绝错误或重复的切点 %#', (...splits)=>{
      expect(()=>analyze({reviewedSplits:splits})).toThrow(RangeError);
    });
  });

  describe.each(['wuxi','address'])('连读字界 %s', material => {
    it.each([[1,.23],[1.27,.23],[.79,.08]])('在 %.2f 倍速和 %.2f 增益下吻合已知的每个起止点', (speed,gain) => {
      const {pcm,rate,spans}=connectedReading(material,{speed,gain});
      const result=analyzeVoiceSample(pcm,rate,material);
      expect(result.alignment).toMatchObject({status:'candidate',method:'pinyin-spectral-onsets-v2',
        reviewBoundaryIndices:material==='wuxi' ? [2,8] : [5],recognizedText:false});
      expect(result.syllables).toHaveLength(spans.length);
      result.syllables.forEach((word,i)=>{
        expect(Math.abs(word.startSec-spans[i][0])).toBeLessThan(.025);
        expect(Math.abs(word.endSec-spans[i][1])).toBeLessThan(.025);
      });
    });
    it.each([false,true])('连续元音听不出交界时保留原文字序和整组回听，字内能量谷 %s', internalDips => {
      const {pcm,rate,spans} = connectedReading(material,{indistinct:true,internalDips});
      const result = analyzeVoiceSample(pcm,rate,material);
      const text = VOICE_MATERIALS.find(m => m.id === material);
      expect(result.alignment.status).toBe('partial');
      expect(result.wordGroups.map(group => group.text)).toEqual(material === 'wuxi' ? ['去无','黑龙'] : ['给我']);
      for (const group of result.wordGroups) {
        expect(Object.keys(group).sort()).toEqual(['wordIndex','wordCount','text','startSec','endSec'].sort());
        expect(Math.abs(group.startSec - spans[group.wordIndex][0])).toBeLessThan(.025);
        expect(Math.abs(group.endSec - spans[group.wordIndex+group.wordCount-1][1])).toBeLessThan(.025);
      }
      const indices = result.syllables.map(w => w.wordIndex);
      expect(indices).toEqual(material === 'wuxi' ? [0,3,4,5,6,9] : [0,1,2,3,6]);
      for (const word of result.syllables) {
        expect(word.char).toBe(text.syllables[word.wordIndex].char);
        expect(Math.abs(word.startSec - spans[word.wordIndex][0])).toBeLessThan(.025);
        expect(Math.abs(word.endSec - spans[word.wordIndex][1])).toBeLessThan(.025);
      }
      const evidence = measuredEvidence(result,text);
      expect(evidence.syllables.map(w => w.wordIndex)).toEqual(indices);
      expect(evidence.wordGroups).toBeUndefined();
    });

    it('元音谱形在 140 毫秒内渐变时保留连读，不虚构一次字首', () => {
      const {pcm,rate} = connectedReading(material,{glide:true});
      const result = analyzeVoiceSample(pcm,rate,material);
      expect(result.alignment.status).toBe('partial');
      expect(result.wordGroups.map(group => group.text)).toEqual(material === 'wuxi' ? ['去无','黑龙'] : ['给我']);
    });
    it('缺读一个字时保留无字的回放', () => {
      const {pcm,rate}=connectedReading(material,{omit:2});
      const result=analyzeVoiceSample(pcm,rate,material);
      expect(result.alignment.status).toBe('unavailable');
      expect(result.syllables).toHaveLength(0);
      expect(result.replaySegments.length).toBeGreaterThan(0);
    });
  });

  it('末字回放排除静音后分离的瞬态尾声', () => {
    const {pcm,rate,spans}=connectedReading('wuxi');
    const withClick=new Float32Array(pcm.length+rate/2);
    withClick.set(pcm);
    withClick[pcm.length+Math.round(.28*rate)]=.55;
    const result=analyzeVoiceSample(withClick,rate,'wuxi');
    expect(result.syllables).toHaveLength(10);
    expect(Math.abs(result.syllables.at(-1).endSec-spans.at(-1)[1])).toBeLessThan(.02);
  });

  it('starts at the phrase after a separated noise burst and keeps the source clock', () => {
    const rate = 16000;
    const phrase = Array.from({ length: 7 }, (_, i) => [0.74 + i * 0.23, 0.92 + i * 0.23, 200 + i * 5]);
    const pcm = pulses(rate, phrase);
    let seed = 81;
    for (let i = Math.round(0.1 * rate); i < Math.round(0.19 * rate); i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      pcm[i] = 0.035 * (seed / 2 ** 31 - 1);
    }
    const result = analyzeVoiceSample(pcm, rate, 'map');
    expect(result.syllables).toHaveLength(7);
    expect(Math.abs(result.syllables[0].startSec - phrase[0][0])).toBeLessThan(0.025);
  });

  it('keeps a short quiet vowel after which the speaker hesitates, and refuses an extra word', () => {
    const rate = 16000;
    const vowel = syntheticVowel(190, [[730,100],[1300,120],[2700,150]], 0.10, rate);
    const tail = Array.from({ length: 7 }, (_, i) => [0.72 + i * 0.23, 0.90 + i * 0.23, 205 + i * 5]);
    function sample(spans) {
      const pcm = pulses(rate, spans);
      for (let i = 0; i < vowel.length; i++) pcm[Math.round(0.23 * rate) + i] = 0.075 * vowel[i];
      return analyzeVoiceSample(pcm, rate, 'map');
    }
    const valid = sample(tail.slice(0, 6));
    expect(valid.syllables).toHaveLength(7);
    expect(Math.abs(valid.syllables[0].startSec - 0.23)).toBeLessThan(0.025);
    expect(sample(tail).syllables).toEqual([]);
  });

  it('asks for confirmation when an isolated short periodic tone could stand in for a missing word', () => {
    const rate = 16000, prefix = [0.10,0.185,170];
    const remaining = Array.from({ length: 6 }, (_, i) => [0.63 + i * 0.24, 0.82 + i * 0.24, 195 + i * 6]);
    const pcm = pulses(rate, [prefix, ...remaining]);
    for (let i = 0; i < Math.round(prefix[1] * rate); i++) pcm[i] *= 0.15;
    const result = analyzeVoiceSample(pcm, rate, 'map');
    expect(result.syllables).toEqual([]);
    expect(result.alignment.reason).toContain('确认朗读起点');
  });

  it.each([8000, 16000, 48000])('recognizes an ambiguous low-frequency lead even without a quiet gap at %i Hz', rate => {
    const tail = Array.from({length: 9}, (_, i) => [0.47 + i * 0.235, 0.65 + i * 0.235, 215 + i * 7]);
    const pcm = pulses(rate, tail);
    // 两个低频干扰的叠加能产生音节候选，却没有持续的可信基频。
    for (let i = 0; i < Math.round(0.45 * rate); i++) {
      const t = i / rate;
      const env = Math.min(1, t / 0.02, (0.45 - t) / 0.015);
      pcm[i] = 0.11 * env * (Math.sin(2 * Math.PI * 82 * t) + 0.52 * Math.sin(2 * Math.PI * 63 * t));
    }
    const suspect = analyzeVoiceSample(pcm, rate, 'wuxi');
    expect(suspect.alignment.reason).toContain('开头以低频声为主');
    expect(suspect.alignment.candidateBoundarySec).toHaveLength(8);
    expect(suspect.alignment.candidateBoundarySec[0]).toBeGreaterThan(0.65);
    expect(suspect.syllables).toEqual([]);
    expect(suspect.summary.medianF0Hz).toBeGreaterThan(200);
    // 同样低的正常有声元音有连续的基频，必须保留首字。
    const voiced = analyzeVoiceSample(pulses(rate, [[0, 0.45, 82], ...tail]), rate, 'wuxi');
    expect(voiced.syllables).toHaveLength(10);
    expect(voiced.syllables[0].medianF0Hz).toBeCloseTo(82, 0);
  });

  it('keeps a soft first syllable and leaves long silent pauses outside both neighboring words', () => {
    const rate = 16000;
    const spans = [[0.15, 0.40, 155], [1.25, 1.5, 200]];
    const pcm = pulses(rate, spans);
    for (let i = 0; i < Math.round(spans[0][1] * rate); i++) pcm[i] *= 0.13;
    const result = analyzeVoiceSample(pcm, rate, 'cat');
    expect(result.syllables).toHaveLength(2);
    result.syllables.forEach((syllable, i) => {
      expect(Math.abs(syllable.startSec - spans[i][0])).toBeLessThan(0.025);
      expect(Math.abs(syllable.endSec - spans[i][1])).toBeLessThan(0.025);
    });
  });

  it('merges valleys in the same unvoiced gap unless a new voiced nucleus intervenes', () => {
    const rate = 16000;
    const pcm = pulses(rate, [[0.1, 0.4, 180], [0.8, 1.1, 200]]);
    // A modulated burst of unvoiced noise has multiple envelope dips between the two vowels.
    let seed = 19;
    for (let i = Math.round(0.43 * rate); i < 0.76 * rate; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const envelope = Math.sin(Math.PI * (i / rate - 0.43) / 0.12) ** 2;
      pcm[i] = 0.032 * envelope * (seed / 2 ** 31 - 1);
    }
    const { alignment, syllables } = analyzeVoiceSample(pcm, rate, 'cat');
    expect(alignment.status).toBe('candidate');
    expect(alignment.candidateBoundarySec).toHaveLength(1);
    expect(alignment.candidateBoundarySec[0]).toBeGreaterThan(0.39);
    expect(alignment.candidateBoundarySec[0]).toBeLessThan(0.81);
    expect(syllables.map(s => s.char)).toEqual(['猫', '咪']);

    const mismatch = analyzeVoiceSample(pcm, rate, 'map');
    expect(mismatch.alignment.reason).toContain('需要 6 处字间分界，本次找到 1 处候选');
    expect(mismatch.alignment.candidateBoundarySec).toEqual(alignment.candidateBoundarySec);
    expect(mismatch.syllables).toEqual([]);
  });

  it('segments the actual stored Mandarin fixture and abstains on unresolved F0', () => {
    const { rate, pcm } = storedSentence();
    const r = analyzeVoiceSample(pcm, rate, 'map');
    expect(r.syllables.map(s => s.char).join('')).toBe('我把地图递给你');
    expect(r.syllables.at(-1).startSec).toBeLessThan(1.46);
    expect(r.syllables.at(-1).endSec).toBeGreaterThan(1.69);
    expect(r.syllables.some(s => s.medianF0Hz === null)).toBe(true);
    expect(r.syllables.every(s => s.confidence === 'candidate')).toBe(true);
  });

  it('keeps audio-only phrase metrics when words do not match the observed count', () => {
    const rate = 8000;
    const r = analyzeVoiceSample(pulses(rate, [[0.1, 1.1, 190]]), rate, 'map');
    expect(r.syllables).toEqual([]);
    expect(r.alignment.status).toBe('unavailable');
    expect(r.summary.medianF0Hz).toBeCloseTo(190, 0);
    const free = analyzeVoiceSample(pulses(rate, [[0.1, 1.1, 190]]), rate, 'free');
    expect(free.syllables).toEqual([]);
    expect(free.alignment.reason).toContain('固定字序');
  });

  it('matches an explicitly marked reference across tempo and pitch change', () => {
    const rate = 8000;
    const marks = Array.from({ length: 7 }, (_, i) => [0.1 + i * 0.22, 0.27 + i * 0.22, 140 + i*28]);
    const change = marks.map(([a,b,hz]) => [a*1.12+0.02, b*1.12+0.02, hz*1.06]);
    const samples = pulses(rate, change);
    const reference = { materialId: 'map', samples: pulses(rate, marks), sampleRate: rate, bounds: marks.map(x => x.slice(0, 2)) };
    const r = analyzeVoiceSample(samples, rate, 'map', { reference });
    expect(r.alignment).toMatchObject({ method: 'reference-acoustic-dtw-v1', status: 'candidate', recognizedText: false });
    r.syllables.forEach((s, i) => {
      expect(Math.abs(s.startSec - change[i][0])).toBeLessThan(0.032);
      expect(Math.abs(s.endSec - change[i][1])).toBeLessThan(0.032);
    });
    const mismatch = analyzeVoiceSample(samples, rate, 'address', { reference });
    expect(mismatch.alignment.method).not.toBe('reference-acoustic-dtw-v1');
  });

  it('preserves manually supplied timing without inventing pitch in a silent word', () => {
    const rate = 8000;
    const pcm = pulses(rate, [[0,0.3,150],[0.75,1,225]]);
    const bounds = [[0,0.12],[0.12,0.26],[0.26,0.40],[0.40,0.52],[0.52,0.64],[0.64,0.80],[0.80,1]];
    const r = analyzeVoiceSample(pcm, rate, 'map', { manualBounds: bounds });
    expect(r.alignment.status).toBe('manual');
    expect(r.syllables[3]).toMatchObject({ confidence: 'manual', startSec: 0.4, endSec: 0.52, medianF0Hz: null, rmsDbfs: null });
    expect(r.syllables[3].pitchEvidence).toMatchObject({ supportedFrames: 0, reason: 'no_active_signal' });
    expect(r.syllables[3].f0ContourHz).toEqual([null, null, null, null, null]);
    expect(() => analyzeVoiceSample(pcm, rate, 'map', { manualBounds: [...bounds].reverse() })).toThrow();
    expect(() => analyzeVoiceSample(pcm, rate, 'map', { manualBounds: [[0,2]] })).toThrow();
  });

  it('measures a brief voiced nucleus on its own evidence and leaves the surrounding bins empty', () => {
    const rate = 16000;
    const pcm = new Float32Array(rate);
    let state = 12345;
    for (let i = 0; i < pcm.length; i++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      pcm[i] = 0.18 * (state / 2 ** 31 - 1);
    }
    pcm.set(syntheticVowel(175, [[650,90],[1480,105],[2480,150]], 0.14, rate), Math.round(rate * 0.43));
    const result = analyzeVoiceSample(pcm, rate, 'a', {manualBounds: [[0, 1]]});
    expect(result.summary.medianF0Hz).toBeNull();
    const [word] = result.syllables;
    expect(word.voicedCoverage).toBeLessThan(0.28);
    expect(word.pitchEvidence.reason).toBeNull();
    expect(word.pitchEvidence.supportedFrames).toBeGreaterThanOrEqual(4);
    expect(word.medianF0Hz).toBeCloseTo(175, 0);
    expect(word.f0ContourHz).toEqual([null, null, expect.closeTo(175, 0), null, null]);
    pcm.fill(1, 0, Math.round(rate * 0.04));
    const clipped = analyzeVoiceSample(pcm, rate, 'a', {manualBounds: [[0, 1]]}).syllables[0];
    expect(clipped.medianF0Hz).toBeNull();
    expect(clipped.pitchEvidence.reason).toBe('clipped');
  });

  it('keeps longest continuous phonation separate from total voiced seconds', () => {
    const rate = 16000;
    const r = analyzeVoiceSample(pulses(rate, [[0.1,0.7,175],[1.0,1.6,210]]), rate, 'a');
    // 波形上的有声条与统计使用同一组帧，不能跨过中间静音。
    const runs = r.voicedRegions;
    expect(runs).toHaveLength(2);
    expect(runs[0][1]).toBeLessThan(.8);
    expect(runs[1][0]).toBeGreaterThan(.9);
    const seconds = runs.map(([start,end])=>end-start);
    expect(seconds.reduce((sum,sec)=>sum+sec,0)).toBeCloseTo(r.summary.voicedSec,3);
    expect(Math.max(...seconds)).toBeCloseTo(r.summary.longestVoicedSec,3);
    expect(r.summary.voicedSec).toBeGreaterThan(1.05);
    expect(r.summary.longestVoicedSec).toBeLessThan(0.66);
    expect(r.summary.longestVoicedSec).toBeGreaterThan(0.48);
    expect(r.quality.recordingCoverage).toBeLessThan(r.quality.voicedCoverage);
  });

  it('reports digital-level differences and rejects silence, clipping and unvoiced noise', () => {
    const rate = 8000, a = pulses(rate, [[0.1,0.8,180]]);
    const b = Float32Array.from(a, x => x*0.5);
    const loud = analyzeVoiceSample(a, rate, 'i'), soft = analyzeVoiceSample(b, rate, 'i');
    expect(loud.summary.rmsDbfs-soft.summary.rmsDbfs).toBeCloseTo(6.0, 1);
    expect(loud.syllables[0].f2Hz).toBeNull();
    let state = 12345;
    const noise = Float32Array.from({ length: rate }, () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return (state / 2**32 - 0.5) * 0.3;
    });
    for (const recording of [new Float32Array(rate), Float32Array.from(a,x=>x>0?1:-1), noise]) {
      const r = analyzeVoiceSample(recording, rate, 'a');
      expect(r.quality.usable).toBe(false);
      expect(r.summary.medianF0Hz).toBeNull();
      expect(r.syllables).toEqual([]);
      expect(JSON.stringify(r)).not.toContain('NaN');
    }
  });

  it('does not generalize F0 from one part of an otherwise active sentence', () => {
    const rate = 8000;
    let seed = 3321;
    const pcm = Float32Array.from({ length: rate * 2 }, (_, n) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return n < 0.53 * rate ? (seed / 2**32 - 0.5) * 0.4 : 0.18 * Math.sin(n * 2 * Math.PI * 173 / rate);
    });
    const partial = analyzeVoiceSample(pcm, rate, 'free');
    expect(partial.quality.usable).toBe(true);
    expect(partial.summary.medianF0Hz).toBeCloseTo(173, 0);
    expect(partial.quality.pitchComparable).toBe(false);
    expect(partial.quality.pitchCoverageByThird[0]).toBeLessThan(0.5);
    expect(partial.quality.pitchCoverageByThird[2]).toBeGreaterThan(0.9);
    expect(analyzeVoiceSample(pcm.slice(rate), rate, 'free').quality.pitchComparable).toBe(true);
  });

  it('reports stable resonance candidates on a known synthetic source-filter vowel', () => {
    const formants = [[640,80],[1480,105],[2440,130]];
    const vowel = syntheticVowel(155, formants);
    const [s] = analyzeVoiceSample(vowel, 16000, 'a').syllables;
    expect(s.medianF0Hz).toBeCloseTo(155, 0);
    for (const [i, key] of ['f1Hz','f2Hz','f3Hz'].entries()) {
      expect(s[key]).not.toBeNull();
      expect(Math.abs(s[key] - formants[i][0])).toBeLessThan(150);
    }
    expect(Number.isFinite(s.highLowBandDb)).toBe(true);
    expect(s.periodicity).toBeGreaterThan(0.9);
  });

  it('keeps a fixed vocabulary and validates sample inputs across browser sample rates', () => {
    expect(VOICE_MATERIALS.find(x=>x.id==='address').syllables[1].char).toBe('地');
    const pcm = pulses(48000, [[0,0.3,215]]);
    expect(analyzeVoiceSample(pcm, 48000, 'u').summary.medianF0Hz).toBeCloseTo(215, 0);
    expect(() => analyzeVoiceSample(pcm, 4000, 'a')).toThrow();
    expect(() => analyzeVoiceSample(Float32Array.of(NaN), 16000, 'a')).toThrow();
    expect(() => analyzeVoiceSample(pcm, 48000, 'unrecognized')).toThrow();
  });
});

describe('首遍的局部点评依据', () => {
  function segments(count, unvoicedCount) {
    const bytes = rehearsalWave(count, {unvoicedCount});
    const pcm = Float32Array.from(new Int16Array(bytes.buffer, 44), n => n / 32768);
    return analyzeVoiceSample(pcm, 16000, 'wuxi');
  }
  it('分享同一遍合成普通话的逐字音色、节奏、音质和音高，保留缺测', () => {
    const {rate,pcm} = storedSentence();
    const sample = analyzeVoiceSample(pcm, rate, 'map');
    const current = measuredEvidence(sample, VOICE_MATERIALS.find(m => m.id === 'map'));
    expect(current.syllables.map(w => w.char)).toEqual([...('我把地图递给你')]);
    expect(current.alignmentStatus).toBe('candidate');
    expect(listeningDirections(current)).toEqual(['timbre','rhythm','voiceQuality','pitch']);
    const readout = current.syllables[3];
    expect(readout).toMatchObject({char:'图',pinyin:'tú',startSec:sample.syllables[3].startSec,
      rmsDbfs:sample.syllables[3].rmsDbfs,f2Hz:sample.syllables[3].f2Hz,periodicity:sample.syllables[3].periodicity});
    expect(readout.f2Hz).toBeGreaterThan(500);
    expect(current.syllables[2].f2Hz).toBeUndefined();
    expect(current.syllables[4].f2Hz).toBeUndefined();
    expect(current.replaySegments).toBeUndefined();
    expect(JSON.stringify(current)).not.toMatch(/samples|pitchEvidence|voicedRegions/);
  });
  it('四种示范回复用同一条原音中实际支持的字和读数完成点评', () => {
    const {rate,pcm}=storedSentence();
    const current=measuredEvidence(analyzeVoiceSample(pcm,rate,'map'),VOICE_MATERIALS.find(m=>m.id==='map'));
    const [wo,gei,ni,tu]=['我','给','你','图'].map(char=>current.syllables.find(p=>p.char===char));
    const length=p=>p.endSec-p.startSec;
    const review=focus=>previewObservation({current,focus});
    const results=[review('timbre'),review('rhythm'),review('voiceQuality'),review('pitch')];
    expect(results[0]).toContain('「我」');
    expect(results[0]).toContain(Math.abs(wo.highLowBandDb)+' dB');
    expect(results[1]).toContain('「给」');
    expect(results[1]).toContain('「你」');
    expect(results[1]).toContain((length(ni)-length(gei)).toFixed(2)+' 秒');
    expect(results[2]).toContain('「图」');
    expect(results[2]).toContain(String(tu.periodicity));
    expect(results[3]).toContain('第 2 段约 '+tu.f0ContourHz[1]+' Hz');
    expect(results[3]).toContain('第 5 段约 '+tu.f0ContourHz[4]+' Hz');
    for (const reply of results) {
      expect(reply).toContain('估算的');
      expect(reply).toMatch(/轻轻延长|轻点一下|轻哼/);
      expect(reply).toContain('回听');
      expect(reply).not.toMatch(/下一遍|再(?:读|录|测)|试一次|哪一遍/);
    }
  });
  it('字界和音高缺失时仍解释本遍可测的节奏，只有旧摘要时只引用整段读数', () => {
    const current=measuredEvidence(segments(16,16),VOICE_MATERIALS[0]);
    const timed=previewObservation({current,focus:'pitch'});
    expect(timed).toContain('缺少可定位的音高');
    expect(timed).toMatch(/区段（[\d.]+–[\d.]+ 秒）/);
    expect(timed).toContain('还无法判断你的轻重或节奏');
    expect(timed).not.toMatch(/再录|下一遍/);
    const summary=previewObservation({current:{detectedMedianF0Hz:270,voicedCoverage:0.45},focus:'pitch'});
    expect(summary).toContain('有声帧基频中位数约为 270 Hz');
    expect(summary).not.toMatch(/再录|下一遍/);
  });
  it('丢失全部音高时仍可按实际秒数比较节奏，不给噪声或停顿配字', () => {
    const sample = segments(16,16);
    expect(sample.quality).toMatchObject({usable:false,signalUsable:true});
    expect(reviewableTake(sample)).toBe(true);
    const take = measuredEvidence(sample,VOICE_MATERIALS[0]);
    expect(take.syllables).toBeUndefined();
    expect(take.detectedMedianF0Hz).toBeUndefined();
    expect(take.replaySegments).toHaveLength(MAX_REPLAY_SEGMENTS);
    expect(listeningDirections(take)).toEqual([]);
    expect(voiceSupportedTake(sample)).toBe(false);
    expect(take.replaySegments[0]).toEqual({startSec:0.1,endSec:0.26,rmsDbfs:expect.any(Number),playbackOnly:true});
    expect(take.replaySegments[1].startSec).toBe(0.32);
  });
  it('未对齐短段可有自己的频谱，缺少周期的区段保持缺测', () => {
    const sample = segments(10,5);
    const current = measuredEvidence(sample, VOICE_MATERIALS[0]);
    expect(current.replaySegments).toHaveLength(10);
    expect(current.replaySegments[0].periodicity).toBeUndefined();
    const tail = current.replaySegments.at(-1);
    expect(tail).toMatchObject({highLowBandDb:expect.any(Number),periodicity:expect.any(Number)});
    expect(tail.f0ContourHz).toHaveLength(5);
    expect(tail.f0ContourHz[0]).toBeNull();
    expect(tail.char).toBeUndefined();
  });
  it.each([0,1])('安静或削波时不会仅凭时长放行 %s', value => {
    const sample=analyzeVoiceSample(new Float32Array(16000).fill(value),16000,'wuxi');
    expect(reviewableTake(sample)).toBe(false);
    expect(sample.replaySegments).toEqual([]);
  });
});
