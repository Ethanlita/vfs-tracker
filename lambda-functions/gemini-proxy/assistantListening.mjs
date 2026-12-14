/** @file 本轮可分享的逐字与区段读数。浏览器和服务端使用同一字段表和方向判定。 */
import { VOICE_MATERIALS } from './assistantMaterials.mjs';

export const MAX_REPLAY_SEGMENTS = 12;
export const PRACTICE_FOCUS = Object.freeze({
  timbre:'共鸣与音色', rhythm:'节奏与轻重', voiceQuality:'音质与发声感受', pitch:'音高与声调',
});

const metricRanges = { rmsDbfs:[-160,0], medianF0Hz:[25,1500], voicedCoverage:[0,1], periodicity:[0,1],
  f1Hz:[100,1500], f2Hz:[200,5000], f3Hz:[400,6500], highLowBandDb:[-160,160] };

const missingPitch = new Set(['clipped','window_too_short','no_active_signal','insufficient_voicing']);
const inRange = (x, min, max) => Number.isFinite(x) && x >= min && x <= max;

/** 拒绝非法区间或量纲，原始样本和任意自由文本不会进入模型上下文。 */
function requireMeasurement(condition) {
  if (!condition) throw Object.assign(new Error('invalid_observations'), {code:'invalid_observations', status:400});
}

/**
 * 校验并复制有界、按时间排序的局部统计。字与拼音由服务端的固定语料提供。
 * @param {object} take 单次录音的秒数、定位状态及局部测量。
 * @param {string} materialId 固定语料标识。
 * @returns {object} 可直接发给模型的逐字读数，或未关联汉字的活动区段。
 */
export function listeningDetails(take, materialId) {
  const words = take.syllables !== undefined;
  if (!words && take.replaySegments === undefined) return {};
  const entries = words ? take.syllables : take.replaySegments;
  requireMeasurement(Array.isArray(entries) && entries.length > 0 && inRange(take.durationSec, 0, 60));
  const labels = VOICE_MATERIALS.find(m => m.id === materialId)?.syllables;
  const partial = take.alignmentStatus === 'partial';
  if (words) {
    requireMeasurement(take.replaySegments === undefined && labels &&
      (partial ? entries.length <= labels.length-2 : ['manual','candidate'].includes(take.alignmentStatus) && entries.length === labels.length));
  } else {
    requireMeasurement(entries.length <= MAX_REPLAY_SEGMENTS && (!take.alignmentStatus || take.alignmentStatus === 'unavailable'));
  }
  let lastEnd = 0, lastWord = -1;
  const result = entries.map((item, index) => {
    requireMeasurement(item && inRange(item.startSec, lastEnd, take.durationSec) &&
      inRange(item.endSec, item.startSec, take.durationSec) && item.endSec > item.startSec);
    lastEnd = item.endSec;
    const out = { startSec:item.startSec, endSec:item.endSec };
    if (words) {
      const wordIndex = partial ? item.wordIndex : index;
      requireMeasurement(Number.isInteger(wordIndex) && wordIndex > lastWord && wordIndex < labels.length);
      lastWord = wordIndex;
      const label = labels[wordIndex];
      requireMeasurement(item.char === label.char);
      if (partial) out.wordIndex = wordIndex;
      Object.assign(out, label);
      const reason = item.pitchMissing;
      if (reason != null) { requireMeasurement(missingPitch.has(reason)); out.pitchMissing = reason; }
    }
    for (const [key, bounds] of Object.entries(metricRanges)) {
      if (item[key] == null) continue;
      requireMeasurement(inRange(item[key], ...bounds));
      out[key] = item[key];
    }
    if (item.f0ContourHz !== undefined) {
      const bins = item.f0ContourHz;
      requireMeasurement(Array.isArray(bins) && bins.length === 5 && bins.every(v => v === null || inRange(v,25,1500)));
      if (bins.some(Number.isFinite)) out.f0ContourHz = [...bins];
    }
    if (out.pitchMissing) requireMeasurement(out.medianF0Hz === undefined && out.f0ContourHz === undefined);
    // 未配字且仅有活动电平的片段可能是底噪。此标记由服务端重算，防止把回听路标当作个人嗓音依据。
    if (!words && !hasVoicing(out)) out.playbackOnly = true;
    return out;
  });
  return words ? {syllables:result} : {replaySegments:result};
}

/** 局部时间窗内是否测到了周期性、基频或在有声窗中估算的频谱特征。 */
function hasVoicing(part) {
  return [part.periodicity,part.medianF0Hz,part.highLowBandDb,part.f1Hz,part.f2Hz,part.f3Hz].some(Number.isFinite) ||
    Boolean(part.f0ContourHz?.some(Number.isFinite));
}

/**
 * 取得能在原录音定位且满足电平、时长门槛的区段，供方向判定和本机示例选取相同证据。
 * @param {object} take 一次录音的逐字或未分字测量。
 * @returns {object[]} 按录音时间排序的可用区段。
 */
export function listeningParts(take) {
  const parts = take.syllables?.length ? take.syllables : (take.replaySegments || []);
  return parts.filter(p => Number.isFinite(p.rmsDbfs) && p.rmsDbfs >= -62 && p.endSec - p.startSec >= 0.045);
}

/**
 * 按实际存在的局部证据确定可点评方向。单独的时长或底噪电平不视为有效练习。
 * @param {object} take 经筛选的逐字或活动区段测量。
 * @returns {string[]} 能在录音中定位的测量方向。
 */
export function listeningDirections(take) {
  const audible = listeningParts(take).filter(part => part.char || hasVoicing(part));
  const directions = [];
  if (audible.some(p => [p.f1Hz,p.f2Hz,p.f3Hz,p.highLowBandDb].some(Number.isFinite))) directions.push('timbre');
  if (audible.length >= 2 || (audible.length && take.alignmentStatus === 'manual')) directions.push('rhythm');
  if (audible.some(p => Number.isFinite(p.periodicity))) directions.push('voiceQuality');
  if (audible.some(p => Number.isFinite(p.medianF0Hz) || p.f0ContourHz?.some(Number.isFinite))) directions.push('pitch');
  return directions;
}
