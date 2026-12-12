/** @file 浏览器端普通话固定语料分析。所有时间都使用原始录音时钟。 */
import { PitchDetector } from 'pitchy';

import { VOICE_MATERIALS } from '../../lambda-functions/gemini-proxy/assistantMaterials.mjs';
import { MAX_REPLAY_SEGMENTS } from '../../lambda-functions/gemini-proxy/assistantListening.mjs';

import { hybridAlignment } from './voiceHybridAlignment.js';
import { connectedBoundaries } from './voiceConnectedBoundaries.js';

export { VOICE_MATERIALS };
export const ACOUSTIC_VERSION = 'mandarin-local-1.8.0';

const HOP = 0.01;
const round = (value, places = 1) => Number.isFinite(value) ? Number(value.toFixed(places)) : null;
const db = energy => energy > 0 ? 10 * Math.log10(energy) : -120;

function quantile(values, q) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = (sorted.length - 1) * q;
  return sorted[Math.floor(index)] + (index % 1) * (sorted[Math.ceil(index)] - sorted[Math.floor(index)]);
}

function level(pcm, lo, hi) {
  let sum = 0, square = 0, clipped = 0;
  const count = hi - lo;
  for (let i = lo; i < hi; i++) {
    const v = pcm[i];
    sum += v;
    square += v * v;
    if (Math.abs(v) >= 0.995) clipped++;
  }
  const power = count ? Math.max(0, square / count - (sum / count) ** 2) : 0;
  return { power, clipped };
}

// 先做低通，再用整数倍率抽取，所有区间仍对应原始录音时钟。
function decimate(pcm, rate) {
  const step = Math.max(1, Math.floor(rate / 10000));
  if (step === 1) return { signal: pcm, rate };
  const half = 8 * step;
  const cutoff = 0.455 / step;
  const kernel = new Float64Array(half * 2 + 1);
  let total = 0;
  for (let n = -half; n <= half; n++) {
    const sinc = n === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * n * cutoff) / (Math.PI * n);
    const c = sinc * (0.5 + 0.5 * Math.cos(Math.PI * n / half));
    kernel[n + half] = c;
    total += c;
  }
  const signal = new Float32Array(Math.ceil(pcm.length / step));
  for (let j = 0; j < signal.length; j++) {
    const center = j * step;
    let sum = 0;
    for (let i = Math.max(0, center - half); i <= Math.min(pcm.length - 1, center + half); i++) {
      sum += kernel[i - center + half] * pcm[i];
    }
    signal[j] = sum / total;
  }
  return { signal, rate: rate / step };
}

// 用不重叠的 10 ms 区间计算覆盖率，另用以其为中心的 48 ms 窗估算基频。
function measureFrames(raw, rate, narrow) {
  const size = Math.round(narrow.rate * 0.048);
  const input = new Float32Array(size);
  const detector = PitchDetector.forFloat32Array(size);
  const frames = [];
  let clipped = 0;
  for (let i = 0; Math.round(i * HOP * rate) < raw.length; i++) {
    const lo = Math.round(i * HOP * rate);
    const hi = Math.min(raw.length, Math.round((i + 1) * HOP * rate));
    const { power, clipped: saturated } = level(raw, lo, hi);
    clipped += saturated;
    const t = (lo + hi) / (2 * rate);
    const offset = Math.round(t * narrow.rate - size / 2);
    const frame = { start: lo / rate, end: hi / rate, t, db: db(power), power,
      clipped: saturated / (hi - lo) >= 0.003, hz: null, periodicity: null, nucleusCandidate: false };
    if (!frame.clipped && frame.db >= -62 && offset >= 0 && offset + size <= narrow.signal.length) {
      input.set(narrow.signal.subarray(offset, offset + size));
      let mean = 0;
      for (const value of input) mean += value / size;
      for (let k = 0; k < size; k++) input[k] -= mean;
      const [hz, clarity] = detector.findPitch(input, narrow.rate);
      frame.nucleusCandidate = hz >= 60 && hz <= 650 && clarity >= 0.75;
      if (frame.nucleusCandidate && clarity >= 0.86) {
        frame.hz = hz;
        frame.periodicity = clarity;
      }
    }
    frames.push(frame);
  }
  // 削波会影响整个基频分析窗，即使中心区间本身没有削波。
  const clippedCenters = frames.map(frame => frame.clipped);
  for (let i = 0; i < frames.length; i++) {
    if (frames[i].nucleusCandidate && clippedCenters.slice(Math.max(0, i - 2), i + 3).some(Boolean)) {
      frames[i].nucleusCandidate = false;
      frames[i].hz = null;
      frames[i].periodicity = null;
    }
  }
  return { frames, clippedFraction: raw.length ? clipped / raw.length : 0 };
}

/** 将整段统计已经采纳的相邻帧合并，保留静音间隔与原始录音时间。 */
function voicedRegions(frames) {
  const spans = [];
  for (const {start, end} of frames) {
    const last = spans.at(-1);
    if (last && last[1] === start) last[1] = end;
    else spans.push([start, end]);
  }
  return spans;
}

function summarize(frames, rate, raw, clippedFraction, start = 0, stop = raw.length / rate) {
  const activeDb = Math.max(-62, (quantile(frames.map(f => f.db), 0.90) ?? -120) - 35);
  const active = frames.filter(f => f.db >= activeDb);
  const reliable = active.filter(f => f.hz !== null);
  const activeSec = active.reduce((sum, f) => sum + f.end - f.start, 0);
  const accepted = new Set(reliable);
  let voicedSec = 0, longest = 0, run = 0;
  for (const f of frames) {
    if (accepted.has(f)) { voicedSec += f.end - f.start; run += f.end - f.start; } else run = 0;
    longest = Math.max(longest, run);
  }
  const coverage = activeSec ? voicedSec / activeSec : 0;
  const flags = [];
  if (stop - start < 0.12) flags.push('片段过短');
  if (clippedFraction >= 0.01) flags.push('录音削波');
  if (activeSec < 0.08) flags.push('有效声音太短或电平过低');
  // 时间与电平可以在缺少可靠周期声时独立使用。
  const signalUsable = flags.length === 0;
  if (voicedSec < 0.07 || coverage < 0.28) flags.push('可信基频覆盖不足');
  const usable = flags.length === 0;
  // 按信号活动时间等分三段，排除开头/结尾的静音；每帧按相交时长分摊。
  const thirdDuration = activeSec / 3;
  const voicedByThird = [0, 0, 0];
  let elapsed = 0;
  for (const frame of active) {
    const next = elapsed + frame.end - frame.start;
    if (frame.hz !== null) {
      for (let bin = 0; bin < 3; bin++) {
        voicedByThird[bin] += Math.max(0, Math.min(next, (bin + 1) * thirdDuration) - Math.max(elapsed, bin * thirdDuration));
      }
    }
    elapsed = next;
  }
  const thirdCoverage = voicedByThird.map(t => thirdDuration ? Math.min(1, t / thirdDuration) : 0);
  const pitchComparable = usable && coverage >= 0.75 && thirdCoverage.every(c => c >= 0.5);
  const pitches = usable ? reliable.map(f => f.hz) : [];
  const p10 = quantile(pitches, 0.1), p90 = quantile(pitches, 0.9);
  const { power } = level(raw, Math.round(start * rate), Math.min(raw.length, Math.round(stop * rate)));
  return { activeDb, usable, reliable,
    quality: { usable, signalUsable, flags, pitchComparable, pitchCoverageByThird: thirdCoverage.map(c => round(c, 3)), voicedCoverage: round(coverage, 3), clippedFraction: round(clippedFraction, 4),
      activeSec: round(activeSec, 3), recordingCoverage: round(voicedSec / (stop - start || 1), 3) },
    summary: { medianF0Hz: round(quantile(pitches, 0.5)), p10F0Hz: round(p10), p90F0Hz: round(p90),
      pitchRangeSt: p10 && p90 ? round(12 * Math.log2(p90 / p10)) : null,
      rmsDbfs: power > 0 && clippedFraction < 0.01 ? round(db(power)) : null,
      voicedSec: round(voicedSec, 3), longestVoicedSec: round(longest, 3) },
  };
}

/**
 * 首次持续元音之前如有明显安静间隔，区分短前导声与轻声起句。
 * 只移动音节搜索起点，所有声学测量仍使用整段录音和原始时钟。
 */
function sentenceStart(frames, first, last, activeDb, narrow) {
  let run = 0;
  let quietFrames = 0;
  let latestQuietEnd = first;
  for (let i = first; i <= last; i++) {
    const frame = frames[i];
    // 保存最近一段持续安静的结束位置，以保留紧跟其后的清辅音声母。
    quietFrames = frame.db < activeDb ? quietFrames + 1 : 0;
    if (quietFrames >= 10) latestQuietEnd = i + 1;
    run = frame.nucleusCandidate && frame.db >= activeDb ? run + 1 : 0;
    if (run < 12) continue;
    if (latestQuietEnd === first) break;
    // 较短的周期声也可能是真实首字。仅分离与后续元音相比明显更弱的前导声。
    const prefix = frames.slice(first, latestQuietEnd);
    const voiced = prefix.filter(f => f.hz !== null && f.db >= activeDb);
    const nucleus = frames.slice(i - run + 1, i + 1);
    const peak = quantile(nucleus.map(f => f.db), 0.8);
    const leadLevel = quantile(voiced.map(f => f.db), 0.8);
    const sustained = supportedWordFrames(voiced).length > 0;
    if (voiced.length >= 10 || (sustained && leadLevel !== null && leadLevel > peak - 10)) break;
    // 短而轻的独立元音也可能是首字。与整段质量筛选一致，检查活动区中可靠周期声的占比。
    const activeCount = prefix.filter(f => f.db >= activeDb).length;
    if (sustained && voiced.length / activeCount >= 0.28) {
      const center = voiced[Math.floor(voiced.length / 2)].t;
      const window = prepareWindow(narrow.signal, narrow.rate, center);
      if (window && bandBalance(window.x, narrow.rate).distributed) break;
      // 窄带周期声可能是轻声元音，也可能是前导音；保留时间供回听。
      return { first, ambiguous: true };
    }
    return { first: latestQuietEnd };
  }
  return { first };
}

// 从能量包络中寻找实际的音节边界。原文只提供字序，不能据此认定用户读对了字。
// 音节数不一致时交由用户标记，不把录音按字数等分。
function inferBounds(frames, material, whole, narrow) {
  const n = material.syllables.length;
  if (!n) return { reason: '此任务没有固定字序' };
  if (!whole.usable) return { reason: '录音质量不足以推测音节边界' };
  const activeStart = frames.findIndex(f => f.db >= whole.activeDb);
  let last = frames.length - 1;
  while (last > activeStart && frames[last].db < whole.activeDb) last--;
  if (n === 1) return { bounds: [[frames[activeStart].start, frames[last].end]] };

  const { first, ambiguous } = sentenceStart(frames, frames.findIndex(f => f.db >= -62), last, whole.activeDb, narrow);
  const envelope = frames.map((_, i) => {
    let sum = 0, weight = 0;
    for (let d = -2; d <= 2; d++) {
      const f = frames[i + d];
      if (!f) continue;
      const w = 3 - Math.abs(d);
      sum += w * f.power * (f.nucleusCandidate ? 1 : 0.4);
      weight += w;
    }
    return Math.max(-80, db(sum / weight));
  });
  const candidates = [];
  for (let i = first + 5; i <= last - 5; i++) {
    const lo = i;
    let hi = i;
    // 连续静音只是一处停顿。用两端寻找发声依据，避免长停顿超过单侧检索窗。
    if (envelope[i] < whole.activeDb) {
      while (hi < last - 5 && envelope[hi + 1] < whole.activeDb) hi++;
      if (hi - lo < 32) hi = lo;
    }
    const middle = Math.floor((lo + hi) / 2);
    i = hi;
    if (lo === hi && (envelope[middle] > envelope[middle - 1] || envelope[middle] > envelope[middle + 1])) continue;
    let left = -Infinity, right = -Infinity;
    for (let j = Math.max(first, lo - 32); j < lo - 1; j++) {
      if (frames[j].nucleusCandidate && frames[j].db >= whole.activeDb) left = Math.max(left, envelope[j]);
    }
    for (let j = hi + 2; j <= Math.min(last, hi + 32); j++) {
      if (frames[j].nucleusCandidate && frames[j].db >= whole.activeDb) right = Math.max(right, envelope[j]);
    }
    const depth = Math.min(left, right) - envelope[middle];
    if (depth >= 4.5) candidates.push({ i: middle, depth });
  }
  // 一个停顿的谷底可能有多个等值点，合并后以中点作为边界候选。
  const groups = [];
  for (const c of candidates) {
    const group = groups[groups.length - 1];
    if (group && c.i - group[group.length - 1].i <= 3) group.push(c);
    else groups.push([c]);
  }
  const bottoms = groups.map(group => {
    const depth = Math.max(...group.map(c => c.depth));
    const best = group.filter(c => c.depth >= depth - 0.5);
    return { i: best[Math.floor(best.length / 2)].i, depth };
  }).sort((a, b) => b.depth - a.depth);
  // 多个局部低谷可能共用远处的元音峰，相邻两处分界之间应有独立的周期声峰。
  function hasNucleus(lo, hi, floor) {
    let run = 0;
    for (let j = lo; j < hi; j++) {
      if (frames[j].db >= whole.activeDb && frames[j].nucleusCandidate && envelope[j] >= floor + 4.5) {
        if (++run >= 3) return true;
      } else run = 0;
    }
    return false;
  }
  const valleys = [];
  for (const candidate of bottoms) {
    const {i} = candidate;
    const next = valleys.findIndex(other => other.i > i);
    const slot = next === -1 ? valleys.length : next;
    const left = valleys[slot-1]?.i, right = valleys[slot]?.i;
    if ((left !== undefined && i - left < 8) || (right !== undefined && right - i < 8)) continue;
    const leftFloor = left === undefined ? envelope[i] : Math.max(envelope[i], envelope[left]);
    const rightFloor = right === undefined ? envelope[i] : Math.max(envelope[i], envelope[right]);
    if (hasNucleus((left ?? first - 1) + 1, i, leftFloor) && hasNucleus(i + 1, right ?? last + 1, rightFloor)) {
      valleys.splice(slot, 0, candidate);
    }
  }
  if (ambiguous) return { candidateBoundarySec:valleys.map(v => round(frames[v.i].t, 5)),
    reason:'开头的短周期声可能属于首字，请回听并确认朗读起点。' };
  const rows = alignmentFeatures(narrow, 0, frames[last].end, HOP);
  const match = connectedBoundaries(frames, rows, first, last, valleys, material, whole.activeDb);
  const candidateBoundarySec = [...new Set([...match.guides, ...match.cuts.map(c => c.i)])]
    .sort((a,b) => a-b).map(i => round(frames[i].t, 5));
  if (!match.cuts.length) {
    return {candidateBoundarySec, reason:`原句有 ${n} 个字，需要 ${n-1} 处字间分界，本次找到 ${candidateBoundarySec.length} 处候选。请回听并标记字界。`};
  }
  // 普通话固定材料以元音或鼻音收尾。最后一个音节核后的长静音截断其范围，排除按键等孤立尾声。
  const lastVowel = frames.findLastIndex((f,i) => i <= last && f.nucleusCandidate && f.db >= whole.activeDb);
  let quiet = 0;
  for (let i = Math.max(lastVowel + 1, match.cuts.at(-1).i + 1); i <= last; i++) {
    quiet = frames[i].db < whole.activeDb ? quiet + 1 : 0;
    if (quiet >= 12) { last = i - quiet; break; }
  }
  const starts = [first, ...match.cuts.map(c => c.i), last + 1];
  const wordStarts = [0, ...match.cuts.map(c => c.after), n];
  const bounds = [];
  for (let i = 0; i < starts.length - 1; i++) {
    let lo = starts[i], hi = starts[i + 1] - 1;
    let onsetDb = whole.activeDb;
    if (i === 0) {
      // 首字可能比正文轻很多。以本字元音为参照回溯辅音起点，仍保留测量底限。
      const levels = frames.slice(lo, hi + 1).filter(f => f.nucleusCandidate).map(f => f.db);
      const localLevel = quantile(levels, 0.8);
      if (localLevel !== null) onsetDb = Math.min(onsetDb, Math.max(-62, localLevel - 35));
    }
    while (lo < hi && frames[lo].db < onsetDb) lo++;
    while (hi > lo && frames[hi].db < whole.activeDb) hi--;
    const region = frames.slice(lo, hi + 1);
    if (region.length < 7 || region.filter(f => f.nucleusCandidate).length < 3) {
      return { candidateBoundarySec, reason: '部分音节缺少周期性声音，请手动确认' };
    }
    if (i === 0 && uncertainLowFrequencyOpening(region, narrow, whole.activeDb)) {
      const guides = candidateBoundarySec.slice(1);
      return { candidateBoundarySec: guides,
        reason: `开头以低频声为主，首字位置不确定。保留了 ${guides.length} 处字间候选（原句需要 ${n - 1} 处），请回听并在波形上标记。` };
    }
    bounds.push([frames[lo].start, frames[hi].end]);
  }
  return { bounds, wordStarts, candidateBoundarySec,
    hints:(match.hints ?? []).map(h => ({wordIndex:h.after-1, timeSec:round(frames[h.i].t,5)})),
    ...(match.phonetic ? {method:'pinyin-spectral-onsets-v2', reviewBoundaryIndices:match.cuts.filter(c => c.spectral).map(c => c.after),
      reason:bounds.length < n ? '部分字界可定位，未分开的字可以整组回听。' : '依据声母和元音的频谱变化估算，请回听核对。'} : {}) };
}

/**
 * 在计算逐字指标之前融合模型时间。仍有歧义的范围不标注单字，不把混合估计当成人工参考。
 * 仅在本次测量里保存对齐时间，以便微调和撤销时复用同一份模型结果。
 */
function refineBounds(inferred, local, modelTimes) {
  const syllables = [], wordGroups = [];
  for (const [i, [startSec,endSec]] of (inferred.bounds || []).entries()) {
    const wordIndex = inferred.wordStarts?.[i] ?? i;
    const wordCount = (inferred.wordStarts?.[i+1] ?? i+1) - wordIndex;
    const span = {wordIndex, startSec:round(startSec,5), endSec:round(endSec,5)};
    if (wordCount === 1) syllables.push(span);
    else {
      const hint = inferred.hints?.find(item => item.wordIndex === wordIndex);
      wordGroups.push({...span, wordCount, suggestedSplitSec:wordCount === 2 ? hint?.timeSec : undefined});
    }
  }
  const {words, decisions} = hybridAlignment({...local, syllables, wordGroups}, modelTimes);
  const hybrid = {decisions, pairs:[], modelTimes};
  if (words.length <= (inferred.bounds?.length ?? 1)) return {...inferred, hybrid};
  const bounds = [], wordStarts = [0];
  const review = new Set(inferred.reviewBoundaryIndices);
  for (const [start,end,text] of words) {
    bounds.push([start,end]);
    wordStarts.push(wordStarts.at(-1) + [...text].length);
  }
  for (const [i, source] of decisions.entries()) {
    if (source !== 'models' && source !== 'spectral') continue;
    review.add(i + 1);
    const group = wordGroups.find(g => g.wordIndex === i && g.wordCount === 2);
    const k = wordStarts.indexOf(i);
    if (group && bounds[k][1] === bounds[k+1][0]) {
      hybrid.pairs.push({...group, suggestedSplitSec:bounds[k][1], source});
    }
  }
  return {...inferred, bounds, wordStarts, hybrid, method:'local-hybrid-v1',
    reviewBoundaryIndices:[...review].sort((a,b) => a-b),
    reason:'已结合本机模型与声学证据估算字界，请回听核对。'};
}

/** 仅接受当前录音内一个已定位双字组的内部切点；两侧外界沿用原估计。 */
function acceptReviewedSplits(proposed, splits) {
  if (!Array.isArray(splits)) throw new RangeError('请提供已确认的连读切点');
  if (!splits.length) return proposed;
  if (!proposed.wordStarts || splits.some(s => !Number.isInteger(s?.wordIndex) || !Number.isFinite(s.timeSec))) {
    throw new RangeError('该录音没有对应的连读切点');
  }
  const bounds = [], wordStarts = [], reviewedSplits = [];
  for (const [i, span] of (proposed.bounds ?? []).entries()) {
    const index = proposed.wordStarts?.[i];
    if (reviewedSplits.at(-1)?.wordIndex === index - 1) continue;
    const split = splits.find(s => s.wordIndex === index);
    wordStarts.push(index);
    if (!split) { bounds.push(span); continue; }
    const t = round(split.timeSec,5);
    // 模型已拆开的双字组允许单独确认或更正。撤销时重新采用这一遍的自动估计。
    const pair = proposed.hybrid?.pairs.find(item => item.wordIndex === index);
    const end = pair?.endSec ?? span[1];
    if ((!pair && proposed.wordStarts[i+1]-index !== 2) || t <= round(span[0],5) || t >= round(end,5)) {
      throw new RangeError('切点须位于这两个连读字之间');
    }
    bounds.push([span[0],t],[t,end]);
    wordStarts.push(index+1);
    reviewedSplits.push({wordIndex:index,timeSec:t});
  }
  if (reviewedSplits.length !== splits.length) throw new RangeError('该字组已变更，请重新选择');
  wordStarts.push(proposed.wordStarts.at(-1));
  return {...proposed, bounds, wordStarts, reviewedSplits, reason:'已采用回听确认的组内字界，其余范围按声学证据估算。'};
}

function validateManual(bounds, material, duration) {
  if (!material.syllables.length || !Array.isArray(bounds) || bounds.length !== material.syllables.length) {
    throw new RangeError('请为每个目标音节标记一个区间');
  }
  let end = 0;
  for (const pair of bounds) {
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(Number.isFinite) ||
        pair[0] < end || pair[1] <= pair[0] || pair[1] > duration + 1e-8) {
      throw new RangeError('音节区间需在录音之内，按发音顺序排列且互不重叠');
    }
    end = pair[1];
  }
}

function prepareWindow(signal, rate, center) {
  const n = Math.round(0.030 * rate);
  const offset = Math.round(center * rate - n / 2);
  if (offset < 1 || offset + n > signal.length) return null;
  const x = new Float64Array(n), pre = new Float64Array(n);
  const alpha = Math.exp(-2 * Math.PI * 60 / rate);
  for (let k = 0; k < n; k++) {
    const w = 0.54 - 0.46 * Math.cos(2 * Math.PI * k / (n - 1));
    x[k] = w * signal[offset + k];
    pre[k] = w * (signal[offset + k] - alpha * signal[offset + k - 1]);
  }
  return { x, pre };
}

// 在两个相近阶数下拟合 LPC 谱包络，保留元音帧内都能复现的谱峰。
function lpcPeaks(x, rate, order) {
  const r = new Float64Array(order + 1);
  for (let lag = 0; lag <= order; lag++) {
    for (let i = lag; i < x.length; i++) r[lag] += x[i] * x[i - lag];
  }
  let error = r[0];
  if (!(error > 1e-10)) return [];
  let a = new Float64Array(order + 1);
  a[0] = 1;
  for (let k = 1; k <= order; k++) {
    let sum = r[k];
    for (let j = 1; j < k; j++) sum += a[j] * r[k - j];
    const reflection = -sum / error;
    if (!Number.isFinite(reflection) || Math.abs(reflection) >= 1) return [];
    const next = a.slice();
    for (let j = 1; j < k; j++) next[j] = a[j] + reflection * a[k - j];
    next[k] = reflection;
    a = next;
    error *= 1 - reflection * reflection;
  }
  // Nearly deterministic sinusoids fit a very low-order resonator; do not report vowel peaks.
  if (error / r[0] < 1e-6) return [];
  const bins = [];
  const upper = Math.min(4900, rate / 2 - 140);
  for (let f = 80; f <= upper; f += 20) {
    const angle = 2 * Math.PI * f / rate;
    let re = 1, im = 0;
    for (let j = 1; j <= order; j++) {
      re += a[j] * Math.cos(j * angle);
      im -= a[j] * Math.sin(j * angle);
    }
    bins.push(-db(re * re + im * im));
  }
  const peaks = [];
  for (let i = 2; i < bins.length - 2; i++) {
    if (bins[i] <= bins[i - 1] || bins[i] < bins[i + 1]) continue;
    const leftFloor = Math.min(...bins.slice(Math.max(0, i - 8), i));
    const rightFloor = Math.min(...bins.slice(i + 1, i + 9));
    if (bins[i] - Math.max(leftFloor, rightFloor) >= 2.3) peaks.push(80 + 20 * i);
  }
  return peaks;
}

/** 用 Goertzel 递推计算一个 DFT 频点的能量。 */
function binPower(x, k) {
  const coeff = 2 * Math.cos(2 * Math.PI * k / x.length);
  let s1 = 0, s2 = 0;
  for (const sample of x) {
    const s = sample + coeff * s1 - s2;
    s2 = s1;
    s1 = s;
  }
  return Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2);
}

/** 在首段缺少连续基频时，检查各处活动谱是否均集中在极低频，避免把前导噪声计为一个字。 */
function uncertainLowFrequencyOpening(region, narrow, activeDb) {
  const active = region.filter(f => f.db >= activeDb &&
    f.t >= region[0].start + 0.024 && f.t <= region.at(-1).end - 0.024);
  if (active.length < 12 || supportedWordFrames(active.filter(f => f.hz !== null)).length) return false;
  // 取七个活动时间位置。即使实际 F0 很低，只要存在持续周期声或有明显谐波就保留。
  for (let i = 0; i < 7; i++) {
    const frame = active[Math.floor((i + 0.5) * active.length / 7)];
    const win = prepareWindow(narrow.signal, narrow.rate, frame.t);
    if (!win) return false;
    const {x} = win;
    const total = x.length * x.reduce((sum, v) => sum + v * v, 0);
    let low = x.reduce((sum, v) => sum + v, 0) ** 2;
    for (let k = 1; k * narrow.rate / x.length < 200; k++) low += 2 * binPower(x, k);
    if (!total || low < 0.90 * total) return false;
  }
  return true;
}

function bandBalance(x, rate) {
  // 对原始 Hamming 窗信号用 Goertzel 求 DFT 频点，再求高低频带能量比。
  let low = 0, high = 0, totalPeak = 0;
  for (let k = Math.ceil(200 * x.length / rate); k * rate / x.length <= 3500; k++) {
    const power = binPower(x, k);
    if (k * rate / x.length < 1500) low += power;
    else high += power;
    totalPeak = Math.max(totalPeak, power);
  }
  return { db: low > 1e-12 && high > 1e-12 ? db(high / low) : null,
    distributed: totalPeak < (low + high) * 0.68 && high > low * 0.00012 };
}

function spectralEvidence(narrow, reliable, start, end) {
  const inner = reliable.filter(f => f.t >= start + 0.024 && f.t <= end - 0.024);
  const output = { f1Hz: null, f2Hz: null, f3Hz: null, highLowBandDb: null };
  if (inner.length < 5) return output;
  const rows = [[], [], []], bands = [];
  // 限制采样中心数，并排除挤在一起的中心，避免密集重叠帧虚增支持度。
  const centers = [0.20, 0.50, 0.80].map(q => inner[Math.round(q * (inner.length - 1))]);
  const sample = centers.filter((f, i) => i === 0 || f.t - centers[i - 1].t >= 0.018);
  for (const frame of sample) {
    const win = prepareWindow(narrow.signal, narrow.rate, frame.t);
    if (!win) continue;
    const band = bandBalance(win.x, narrow.rate);
    if (band.db !== null) bands.push(band.db);
    if (!band.distributed || frame.hz > 355) continue;
    const order = Math.round(narrow.rate / 1000) + 2;
    const a = lpcPeaks(win.pre, narrow.rate, order);
    const b = lpcPeaks(win.pre, narrow.rate, order + 2);
    // Retain resonance identity by order, so losing F1 cannot silently relabel F2 as F1.
    if (a.length < 2 || b.length < 2 || a[0] < Math.max(210, 1.45 * frame.hz) ||
        a[0] > 1150 || a[1] < Math.max(600, a[0] + 230) || a[1] > 3450) continue;
    for (let i = 0; i < Math.min(3, a.length, b.length); i++) {
      if (i === 2 && (a[i] < Math.max(1400, a[1] + 220) || a[i] > 4500)) continue;
      if (Math.abs(a[i] - b[i]) <= [110, 180, 240][i]) rows[i].push((a[i] + b[i]) / 2);
    }
  }
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].length >= 2 && Math.max(...rows[i]) - Math.min(...rows[i]) <= [180, 300, 380][i]) {
      output[['f1Hz', 'f2Hz', 'f3Hz'][i]] = round(quantile(rows[i], 0.5), 0);
    }
  }
  output.highLowBandDb = round(quantile(bands, 0.5));
  return output;
}

const ALIGN_HOP = 0.02;

// 八个带通频段的短时对数能量。整句归一化电平，每帧归一化频谱形状，使练习音量变化仍可比较。
function alignmentFeatures(narrow, start, end, hop = ALIGN_HOP) {
  const bins = Math.max(1, Math.ceil((end - start) / hop));
  const rows = Array.from({ length: bins }, () => new Float64Array(9));
  const rate = narrow.rate;
  const lo = Math.max(0, Math.floor(start * rate));
  const hi = Math.min(narrow.signal.length, Math.ceil(end * rate));
  const spanSamples = rate * hop;
  const bands = [200, 350, 550, 850, 1250, 1800, 2600, 3500];
  for (const [b, center] of bands.entries()) {
    const omega = 2 * Math.PI * center / rate;
    const alpha = Math.sin(omega) / 2.8;
    const feed = alpha / (1 + alpha);
    const a1 = -2 * Math.cos(omega) / (1 + alpha);
    const a2 = (1 - alpha) / (1 + alpha);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let s = lo; s < hi; s++) {
      const x = narrow.signal[s];
      const y = feed * (x - x2) - a1 * y1 - a2 * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
      const row = rows[Math.min(bins - 1, Math.floor((s - lo) / spanSamples))];
      row[b] += y * y;
      if (b === 0) row[8] += x * x;
    }
  }
  const levelRef = quantile(rows.map(row => db(row[8])), 0.85);
  for (const row of rows) {
    const max = db(Math.max(...row.subarray(0, 8)));
    const levelDb = db(row[8]) - levelRef;
    for (let b = 0; b < 8; b++) row[b] = levelDb < -40 ? 0 : Math.max(-32, db(row[b]) - max) / 20;
    row[8] = Math.max(-40, Math.min(8, levelDb)) / 16;
  }
  return rows;
}

function featureDistance(a, b) {
  let sum = 0;
  for (let k = 0; k < 8; k++) sum += (a[k] - b[k]) ** 2;
  return Math.sqrt(sum / 8 + 0.24 * (a[8] - b[8]) ** 2);
}

function warpPath(source, target) {
  const n = source.length, m = target.length;
  if (n < 4 || m < 4 || n / m > 1.95 || m / n > 1.95) return null;
  const best = new Float64Array(n * m).fill(Infinity);
  const trace = new Uint8Array(n * m);
  // 只允许相邻帧以 1:1、1:2 或 2:1 对齐，避免多个连续音节塌缩到同一帧。
  for (let i = 0; i < n; i++) {
    const predicted = i * (m - 1) / (n - 1);
    const width = Math.max(8, Math.ceil(0.24 * m));
    for (let j = Math.max(0, Math.floor(predicted - width)); j <= Math.min(m - 1, Math.ceil(predicted + width)); j++) {
      const index = i * m + j;
      const distance = featureDistance(source[i], target[j]);
      if (!i && !j) { best[index] = distance; continue; }
      let cost = i && j ? best[(i - 1) * m + j - 1] + 2 * distance : Infinity;
      let step = 1;
      if (i >= 2 && j >= 1) {
        const alt = best[(i - 2) * m + j - 1] + 2 * distance + featureDistance(source[i - 1], target[j]) + 0.04;
        if (alt < cost) { cost = alt; step = 2; }
      }
      if (i >= 1 && j >= 2) {
        const alt = best[(i - 1) * m + j - 2] + 2 * distance + featureDistance(source[i], target[j - 1]) + 0.04;
        if (alt < cost) { cost = alt; step = 3; }
      }
      best[index] = cost;
      trace[index] = step;
    }
  }
  const cost = best[n * m - 1] / (n + m);
  if (!Number.isFinite(cost) || cost > 0.48) return null;
  let i = n - 1, j = m - 1;
  const mapped = new Float64Array(n);
  while (i > 0 && j > 0) {
    mapped[i] = j;
    const step = trace[i * m + j];
    if (step === 2) { mapped[i - 1] = j - 0.5; i -= 2; j--; }
    else if (step === 3) { i--; j -= 2; }
    else { i--; j--; }
  }
  return { mapped, cost };
}

function matchReference(reference, ctx, material, whole) {
  if (!reference || reference.materialId !== material.id || material.syllables.length < 2 || !whole.usable) return null;
  const { samples, sampleRate, bounds } = reference;
  if (!(samples instanceof Float32Array) || !Number.isFinite(sampleRate) || sampleRate < 8000 ||
      sampleRate > 192000 || samples.length / sampleRate > 60) return null;
  validateManual(bounds, material, samples.length / sampleRate);
  const first = bounds[0][0], last = bounds[bounds.length - 1][1];
  const active = ctx.frames.filter(f => f.db >= whole.activeDb);
  if (!active.length) return null;
  const start = active[0].start, end = active[active.length - 1].end;
  // Bound the search and its memory on mobile. Longer tests retain their whole-sample metrics.
  if (last - first > 16 || end - start > 16) return null;
  const lo = Math.floor(first * sampleRate), hi = Math.ceil(last * sampleRate);
  const refPCM = samples.subarray(lo, hi);
  if (refPCM.some(x => !Number.isFinite(x))) return null;
  const src = alignmentFeatures(decimate(refPCM, sampleRate), 0, refPCM.length / sampleRate);
  const dst = alignmentFeatures(ctx.narrow, start, end);
  const distinctive = Math.max(...src.map(row => featureDistance(src[Math.floor(src.length / 2)], row)));
  if (distinctive < 0.24) return null;
  const match = warpPath(src, dst);
  if (!match) return null;
  const mapTime = t => {
    if (t <= first) return start;
    if (t >= last) return end;
    const idx = Math.max(0, Math.min(src.length - 1, (t - first) / ALIGN_HOP - 0.5));
    const left = match.mapped[Math.floor(idx)], right = match.mapped[Math.ceil(idx)];
    return Math.min(end, start + (left + (right - left) * (idx % 1) + 0.5) * ALIGN_HOP);
  };
  const spans = bounds.map(([a, b]) => [mapTime(a), mapTime(b)]);
  for (let i = 0; i < spans.length; i++) {
    const [a, b] = spans[i];
    if (b - a < 0.065 || !ctx.frames.some(f => f.t >= a && f.t < b && f.nucleusCandidate)) return null;
    const residuals = [];
    for (let k = 0; k < src.length; k++) {
      const time = first + (k + 0.5) * ALIGN_HOP;
      if (time >= bounds[i][0] && time < bounds[i][1]) {
        residuals.push(featureDistance(src[k], dst[Math.round(match.mapped[k])]));
      }
    }
    if (!residuals.length || quantile(residuals, 0.65) > 0.63) return null;
  }
  return { bounds: spans, method: 'reference-acoustic-dtw-v1', distance: round(match.cost, 3),
    reason: '参照你上次回听标记的同一句，按频带能量匹配字序，请核对本次分界' };
}

/** 提取字内连续四个以上的可信帧，避免送气或停顿淹没可测的短元音。 */
function supportedWordFrames(reliable) {
  const supported = [];
  let first = 0;
  for (let i = 1; i <= reliable.length; i++) {
    if (i < reliable.length && reliable[i - 1].end === reliable[i].start) continue;
    if (i - first >= 4) supported.push(...reliable.slice(first, i));
    first = i;
  }
  return supported;
}

/** 在原时间轴等分五段，仅报告有可靠帧支持的位置。 */
function pitchContour(reliable, start, end) {
  return Array.from({ length: 5 }, (_, i) => {
    const values = reliable.filter(f => Math.min(4, Math.floor(5 * (f.t - start) / (end - start))) === i);
    return values.length >= 2 ? round(quantile(values.map(f => f.hz), 0.5)) : null;
  });
}

/** 从活动电平定位可回听区段。短暂的低电平（小于 50 ms）可以出现在同一区段内部。 */
function replaySegments(frames, activeDb, narrow) {
  const groups = [];
  let group;
  for (const frame of frames) {
    if (frame.db < activeDb || frame.clipped) continue;
    if (!group || frame.start - group.at(-1).end >= 0.05 - 1e-6) {
      group = [];
      groups.push(group);
    }
    group.push(frame);
  }
  // 只分享最多十二个区段的统计值，不传逐帧数据。按录音顺序保留，不推测对应的汉字。
  return groups.filter(part => part.reduce((sum, f) => sum + f.end - f.start, 0) >= 0.08 - 1e-6).slice(0, MAX_REPLAY_SEGMENTS).map(part => {
    const startSec = part[0].start, endSec = part.at(-1).end;
    const voiced = supportedWordFrames(part.filter(f => f.hz !== null && f.t - 0.024 >= startSec && f.t + 0.024 <= endSec));
    const power = part.reduce((sum, f) => sum + f.power * (f.end - f.start), 0);
    const activeSec = part.reduce((sum, f) => sum + f.end - f.start, 0);
    // 单个短区段内有持续的一串周期帧时才概括频谱，避免把几个未知元音混为一次共振峰测量。
    const compactVoicing = voiced.length >= 5 && endSec - startSec <= 0.30 &&
      voiced.every((frame, i) => !i || frame.start === voiced[i - 1].end);
    const spectrum = compactVoicing ? spectralEvidence(narrow, voiced, startSec, endSec) : {};
    return { startSec: round(startSec, 5), endSec: round(endSec, 5),
      ...spectrum, periodicity: round(quantile(voiced.map(f => f.periodicity), 0.5), 3),
      rmsDbfs: round(db(power / activeSec)), medianF0Hz: round(quantile(voiced.map(f => f.hz), 0.5)),
      f0ContourHz: pitchContour(voiced, startSec, endSec) };
  });
}

function describeSyllable(label, span, status, ctx) {
  const [start, end] = span;
  const frames = ctx.frames.filter(f => f.t >= start && f.t < end);
  // 基频分析窗须完整位于本音节内，避免误把相邻字的基频算进来。
  const within = frames.map(f => (f.t - 0.024 >= start && f.t + 0.024 <= end) ? f : { ...f, hz: null });
  const lo = Math.round(start * ctx.rate), hi = Math.min(ctx.pcm.length, Math.round(end * ctx.rate));
  const clipped = level(ctx.pcm, lo, hi).clipped / (hi - lo || 1);
  const part = summarize(within, ctx.rate, ctx.pcm, clipped, start, end);
  // 整句的覆盖率门槛不能判断某个元音是否可测；保留元音内部的局部证据。
  const reliable = clipped >= 0.01 ? [] : supportedWordFrames(part.reliable);
  let reason = null;
  if (clipped >= 0.01) reason = 'clipped';
  else if (end - start < 0.048) reason = 'window_too_short';
  else if (!part.quality.activeSec) reason = 'no_active_signal';
  else if (!reliable.length) reason = 'insufficient_voicing';
  return { ...label, startSec: round(start, 5), endSec: round(end, 5), durationSec: round(end - start, 3),
    confidence: status, voicedCoverage: part.quality.voicedCoverage, medianF0Hz: round(quantile(reliable.map(f => f.hz), 0.5)),
    pitchEvidence: { reliableFrames: part.reliable.length, supportedFrames: reliable.length,
      voicedSec: part.summary.voicedSec, longestRunSec: part.summary.longestVoicedSec, reason },
    rmsDbfs: part.summary.rmsDbfs, f0ContourHz: pitchContour(reliable, start, end),
    periodicity: round(quantile(reliable.map(f => f.periodicity), 0.5), 3),
    ...spectralEvidence(ctx.narrow, reliable, start, end) };
}

/**
 * 分析一条本机单声道录音，返回带版本、缺测原因及时间区间的声学结果。
 * @param {Float32Array} samples 归一化单声道 PCM
 * @param {number} sampleRate 原始采样率（Hz）
 * @param {string} materialId VOICE_MATERIALS 中的语料标识
 * @param {object} options 可选人工区间 manualBounds、同句参考 reference、模型时间 modelTimes 或已回听确认的组内切点 reviewedSplits
 * @returns {object} 电平单位为 dBFS。voicedCoverage 分母为有效活动区，recordingCoverage 分母为整条录音。
 */
export function analyzeVoiceSample(samples, sampleRate, materialId, options = {}) {
  if (!(samples instanceof Float32Array) || !Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 192000) {
    throw new TypeError('需要 8–192 kHz 的单声道 Float32 PCM');
  }
  const duration = samples.length / sampleRate;
  if (duration > 60.000001) throw new RangeError('单次录音最长 60 秒');
  const material = VOICE_MATERIALS.find(m => m.id === materialId);
  if (!material) throw new RangeError('未知的练习材料');
  for (const sample of samples) if (!Number.isFinite(sample)) throw new TypeError('录音中含无效采样');
  const manual = options.manualBounds !== undefined;
  if (manual) validateManual(options.manualBounds, material, duration);
  const narrow = decimate(samples, sampleRate);
  const { frames, clippedFraction } = measureFrames(samples, sampleRate, narrow);
  const whole = summarize(frames, sampleRate, samples, clippedFraction);
  const ctx = { pcm: samples, rate: sampleRate, narrow, frames };
  const ref = !manual && options.reference ? matchReference(options.reference, ctx, material, whole) : null;
  const inferred = manual ? { bounds: options.manualBounds } : (ref || inferBounds(frames, material, whole, narrow));
  const regions = voicedRegions(whole.reliable);
  const segments = !inferred.bounds && whole.quality.signalUsable ? replaySegments(frames, whole.activeDb, narrow) : [];
  let proposed = inferred;
  if (options.modelTimes && !manual && !ref && whole.quality.usable && material.kind === 'sentence') {
    const local = {materialId, durationSec:round(duration,5), quality:whole.quality,
      voicedRegions:regions, replaySegments:segments,
      alignment:{status:inferred.bounds ? 'partial' : 'unavailable', candidateBoundarySec:inferred.candidateBoundarySec}};
    proposed = refineBounds(inferred, local, options.modelTimes);
  }
  if (options.reviewedSplits !== undefined) proposed = acceptReviewedSplits(proposed, options.reviewedSplits);
  const partial = Boolean(proposed.wordStarts && proposed.bounds.length < material.syllables.length);
  const status = !proposed.bounds ? 'unavailable' : manual ? 'manual' : partial ? 'partial' : 'candidate';
  const syllables = [], wordGroups = [];
  for (const [i, span] of (proposed.bounds || []).entries()) {
    const wordIndex = proposed.wordStarts?.[i] ?? i;
    const wordCount = (proposed.wordStarts?.[i+1] ?? i+1) - wordIndex;
    if (wordCount === 1) {
      const measure = describeSyllable(material.syllables[wordIndex], span, status, ctx);
      syllables.push(partial ? {...measure, wordIndex} : measure);
    } else {
      const hint = wordCount === 2 && proposed.hints?.find(h => h.wordIndex === wordIndex && h.timeSec > span[0] && h.timeSec < span[1]);
      wordGroups.push({wordIndex, wordCount, ...(hint ? {suggestedSplitSec:hint.timeSec} : {}), text:material.syllables.slice(wordIndex, wordIndex+wordCount).map(s => s.char).join(''),
        startSec:round(span[0],5), endSec:round(span[1],5)});
    }
  }
  return { algorithmVersion: ACOUSTIC_VERSION, materialId, text: material.text, durationSec: round(duration, 5),
    quality: whole.quality, summary: whole.summary, voicedRegions: regions,
    alignment: { referenceStatus: manual || !options.reference ? 'unused' : (ref ? 'matched' : 'unmatched'),
      method: manual ? 'listener-marked' : (proposed.method || 'envelope-nuclei-v5'), status,
      reason: proposed.reason ?? (manual ? '用户已回听标记' : '按能量谷和周期性估计字序，请回听核对'),
      ...(proposed.candidateBoundarySec ? { candidateBoundarySec: proposed.candidateBoundarySec } : {}),
      ...(proposed.reviewBoundaryIndices?.length ? {reviewBoundaryIndices:proposed.reviewBoundaryIndices} : {}),
      ...(proposed.hybrid ? {hybrid:proposed.hybrid} : {}),
      ...(proposed.reviewedSplits?.length ? {reviewedSplits:proposed.reviewedSplits} : {}),
      referenceDistance: ref?.distance ?? null, recognizedText: false },
    replaySegments: proposed.bounds ? [] : segments,
    syllables, ...(partial ? {wordGroups} : {}) };
}
