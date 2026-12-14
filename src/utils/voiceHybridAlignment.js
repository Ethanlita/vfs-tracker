/** @file 普通话固定短句混合字界。读取同一时钟的 VFS、局部均衡 Charsiu 与原音 Qwen3 结果，生成用于回听与测量的区间。 */
import { VOICE_MATERIALS } from '../../lambda-functions/gemini-proxy/assistantMaterials.mjs';

// 单个 Qwen 时间格不足以支持单字，两个模型的交界最多相差一个时间格。
const step = 0.08;
const epsilon = 1e-6;
const near = (a, b, limit = step) => Math.abs(a - b) <= limit + epsilon;

/** 只有连续的原音周期声能支持一个字。单看模型时长会把静音也拆成多个字。 */
function voiced(regions, start, end) {
  return end - start > step + epsilon &&
    regions.some(([lo, hi]) => Math.min(end, hi) - Math.max(start, lo) >= 0.03 - epsilon);
}

/** 逐位置核查原始时间戳。无效字占据自己的槽位，避免后面的同音字或重复字向前错位。 */
function modelSpans(chars, duration, charsiuWords, qwenMs) {
  if (charsiuWords.length !== chars.length || qwenMs.length !== 2 * chars.length) {
    throw new RangeError('模型输出长度与语料不一致');
  }
  const fine = [], coarse = [];
  for (const [i, char] of chars.entries()) {
    const [a, b, label] = charsiuWords[i];
    if (label !== char || !Number.isFinite(a) || !Number.isFinite(b) ||
        a < (fine.at(-1)?.[1] ?? 0) || a >= b || b > duration + epsilon) {
      throw new RangeError('声韵母区间与语料或录音时钟不符');
    }
    fine.push([a, b]);
    const left = qwenMs[2*i], right = qwenMs[2*i+1];
    // 句尾量化到最近的 80 ms 格点时，允许最后一格超出半步以内，仅取录音内的部分。
    const limit = duration + (i === chars.length - 1 ? step / 2 : 0);
    const stop = Math.min(duration, right / 1000);
    const valid = Number.isInteger(left) && Number.isInteger(right) && left >= 0 &&
      stop - left / 1000 > step + epsilon && right / 1000 <= limit + epsilon;
    coarse.push(valid ? [left / 1000, stop] : null);
  }
  return {fine, coarse};
}

/** 两模型核对同一字缝的两端。声学候选需有独立的粗定位支持，模型空档不取中点。 */
function modelCut(i, fine, coarse, hint) {
  const before = coarse[i-1], after = coarse[i];
  if (!before || !after || before[1] > after[0]) return null;
  if (Number.isFinite(hint) && near(before[1], after[0]) && near(hint, before[1]) && near(hint, after[0])) {
    return {left:hint, right:hint, source:'spectral'};
  }
  const left = fine[i-1][1], right = fine[i][0];
  if (!near(left, before[1]) || !near(right, after[0])) return null;
  return {left, right, source:'models'};
}

/** 在 VFS 尚无完整字序时，按实测声段寻找与模型相符的外界，排除录音首尾的孤立噪声。 */
function extent(segments, side, coarse, fine) {
  const target = coarse?.[side];
  if (!Number.isFinite(target)) return null;
  const key = side === 0 ? 'startSec' : 'endSec';
  const matches = segments.map(s => s[key]).filter(t => near(t, target, 0.12));
  if (matches.length === 1) return matches[0];
  return near(target, fine[side]) ? fine[side] : null;
}

/** VFS 未分配字序时，两个相邻声段能独立验证模型给出的停顿两端，包括粗模型漏字时。 */
function pauseCut(segments, left, right) {
  const pairs = [];
  for (let j = 1; j < segments.length; j++) {
    const a = segments[j-1].endSec, b = segments[j].startSec;
    if (near(a, left, 0.12) && near(b, right, 0.12)) {
      pairs.push({left:a, right:b, source:'pause'});
    }
  }
  return pairs.length === 1 ? pairs[0] : null;
}

/** 将现有分组或整句按候选切分。每个新字必须有自己的周期帧，冲突处合并并保留其余定位。 */
function splitSpan(span, model, local, decisions) {
  const {index, count, start, end, hint} = span;
  const {fine, coarse} = model;
  const pieces = [];
  let first = index, from = start;
  for (let i = index + 1; i < index + count; i++) {
    const pause = local.alignment.status === 'unavailable' &&
      pauseCut(local.replaySegments, fine[i-1][1], fine[i][0]);
    const point = pause || modelCut(i, fine, coarse, hint);
    const leftStart = Math.max(from, fine[i-1][0]);
    const rightEnd = Math.min(end, fine[i][1]);
    // 两模型同时划出的空档也可能吞掉低电平语音。
    const supported = point && point.left > from && point.right < end && voiced(local.voicedRegions, leftStart, point.left) &&
      voiced(local.voicedRegions, point.right, rightEnd) &&
      !voiced(local.voicedRegions, point.left, point.right);
    if (!supported) {
      decisions[i-1] = point ? 'weak' : 'disagree';
      continue;
    }
    pieces.push({index:first, count:i-first, start:from, end:point.left});
    decisions[i-1] = point.source;
    first = i;
    from = point.right;
  }
  pieces.push({index:first, count:index+count-first, start:from, end});
  return pieces;
}

/**
 * 对同一遍固定短句的未校准录音做本机对齐。模型输入按字序固定槽位，时间戳使用原音毫秒。
 * @param {object} local analyzeVoiceSample 的自动测量
 * @param {object} models 均衡版 Charsiu 的 [起秒, 止秒, 字] 数组与 Qwen 原始成对时间戳
 * @returns {object} 按时间排序的区间、组和每处字界的依据
 */
export function hybridAlignment(local, {charsiuWords, qwenMs}) {
  const material = VOICE_MATERIALS.find(m => m.id === local.materialId);
  const chars = material?.syllables.map(s => s.char);
  if (!chars?.length || local.alignment.status === 'manual' || local.alignment.reviewedSplits?.length ||
      local.alignment.referenceStatus === 'matched') {
    throw new RangeError('请先保留已校准的字界');
  }
  const unavailable = {words:[], wordGroups:[], decisions:[], status:'unavailable'};
  if (!local.quality.usable) return unavailable;
  const model = modelSpans(chars, local.durationSec, charsiuWords, qwenMs);
  const spans = local.syllables.map((s, i) => ({
    index:s.wordIndex ?? i, count:1, start:s.startSec, end:s.endSec,
  }));
  for (const group of local.wordGroups ?? []) {
    spans.push({index:group.wordIndex, count:group.wordCount, start:group.startSec,
      end:group.endSec, hint:group.suggestedSplitSec});
  }
  if (!spans.length) {
    const {fine, coarse} = model;
    // 缺少字序时先核对至少两处相互独立的声学锚点，拒绝给持续单音强配整句。
    const anchors = new Set();
    for (const t of local.alignment.candidateBoundarySec ?? []) {
      const index = fine.findIndex(([start], i) => i > 0 && near(t, start));
      if (index !== -1) anchors.add(index);
    }
    if (anchors.size < 2) return unavailable;
    const start = extent(local.replaySegments, 0, coarse[0], fine[0]);
    const end = extent(local.replaySegments, 1, coarse.at(-1), fine.at(-1));
    if (start === null || end === null || !voiced(local.voicedRegions, start, end)) return unavailable;
    spans.push({index:0, count:chars.length, start, end});
  }
  const decisions = Array(chars.length - 1).fill('local');
  const words = [], wordGroups = [];
  for (const span of spans.sort((a,b) => a.index - b.index)) {
    for (const part of splitSpan(span, model, local, decisions)) {
      const {index, count, start, end} = part;
      const text = chars.slice(index, index + count).join('');
      words.push([start, end, text]);
      if (count > 1) wordGroups.push({wordIndex:index, wordCount:count, startSec:start, endSec:end, text});
    }
  }
  return {words, wordGroups, decisions, status:wordGroups.length ? 'partial' : 'candidate'};
}

/** 仅对存在未定位字界且有足够声学依据的固定短句请求模型。人工校准与参考匹配优先。 */
export function canRefineAlignment(analysis) {
  if (!analysis?.quality?.usable || !Number.isFinite(analysis.durationSec) || analysis.durationSec < 0.1 || analysis.durationSec > 30) return false;
  const {alignment, materialId} = analysis;
  if (!alignment || alignment.hybrid || alignment.reviewedSplits?.length || alignment.referenceStatus === 'matched') return false;
  if (!VOICE_MATERIALS.some(m => m.id === materialId && m.kind === 'sentence')) return false;
  return alignment.status === 'partial' ||
    (alignment.status === 'unavailable' && alignment.candidateBoundarySec?.length >= 2);
}
