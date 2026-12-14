/** @file 本机试玩的示范点评。用当前发声的可定位证据，示范如何给出一项听者可以直接尝试的练习。 */
import { listeningDirections, listeningParts, PRACTICE_FOCUS } from '../../../lambda-functions/gemini-proxy/assistantListening.mjs';

const duration = p => p.endSec - p.startSec;
const spectralMetrics = [
  ['f2Hz','第二共振峰','Hz'], ['f1Hz','第一共振峰','Hz'], ['f3Hz','第三共振峰','Hz'], ['highLowBandDb','高低频带能量比','dB'],
];

/** 音色优先选本遍有同一读音且量到同一指标的两处，否则描述一处实际频谱。 */
function timbre(parts, where) {
  const exercise = '如果你想让音色亮一点，保持舒服的音高，把这个元音轻轻延长，从圆唇慢慢过渡到嘴角自然展开。听哪一处亮一点，又仍然是原来那个元音。';
  for (const [key,label,unit] of spectralMetrics) {
    const measured = parts.filter(p => p.pinyin && Number.isFinite(p[key]));
    for (const [i,a] of measured.entries()) {
      const b = measured.slice(i+1).find(p => p.pinyin === a.pinyin);
      if (b) return where(a)+'和'+where(b)+'读音相同，'+label+'分别约为 '+a[key]+' 和 '+b[key]+' '+unit+'。回听这两处，留意你说同一个元音时明暗是否相近。'+exercise;
    }
  }
  const p = parts.find(p => Number.isFinite(p.highLowBandDb));
  if (p) {
    const balance = p.highLowBandDb === 0 ? '两个频带的能量接近' :
      '高频带能量比低频带'+(p.highLowBandDb > 0 ? '高' : '低')+'约 '+Math.abs(p.highLowBandDb)+' dB';
    return '你说到'+where(p)+'时，元音的'+balance+'。单凭这个比例不能判定你听起来偏暗或偏亮，回听原词可以核对。'+exercise;
  }
  const part = parts.find(p => spectralMetrics.some(([key]) => Number.isFinite(p[key])));
  const [key,label,unit] = spectralMetrics.find(([key]) => Number.isFinite(part[key]));
  return where(part)+'的'+label+'约为 '+part[key]+' '+unit+'。这处有元音的测量，可以用来听自己的音色。'+exercise;
}

/** 比较本遍时长差异最大的一对相邻已测区段；未分字时只引用时间。 */
function rhythm(parts, where) {
  const spoken = parts.filter(p => !p.playbackOnly);
  if (!spoken.length) return where(parts[0])+'记录到声音活动，却没有可定位的发声证据。请先回听这个时间段，听听里面有没有你的说话声，目前还无法判断你的轻重或节奏。';
  if (spoken.length === 1) return where(spoken[0])+'包含可定位的发声。只有这一处，暂时看不出相邻字的节奏差别。若想让收尾更清楚，轻声说完整个词，听最后的元音有没有被带过去。';
  const difference = i => Math.abs(duration(spoken[i])-duration(spoken[i-1]));
  let end = 1;
  for (let i=2; i<spoken.length; i++) if (difference(i)>difference(end)) end=i;
  const a=spoken[end-1], b=spoken[end];
  const lengths=where(a)+'约 '+duration(a).toFixed(2)+' 秒，'+where(b)+'约 '+duration(b).toFixed(2)+' 秒。';
  const timing = difference(end) < 0.01 ? '两处时长接近，测得的边界之间相隔约 '+(b.startSec-a.endSec).toFixed(2)+' 秒。' :
    (duration(b)>duration(a) ? '后一个' : '前一个')+'多持续了约 '+difference(end).toFixed(2)+' 秒。';
  return lengths+timing+'回听时留意你想强调的那个音有没有一带而过。如果你想让重点更清楚，用手指轻点一下你想强调的音，把它的元音说完整，听相邻的音能不能顺畅带过去。';
}

/** 用覆盖时间格最多的一段定位音高。只比较有读数的位置，保留空缺。 */
function pitch(parts, where) {
  const bins = p => (p.f0ContourHz || []).map((hz,i) => ({hz,i})).filter(b => Number.isFinite(b.hz));
  const measured = parts.filter(p => Number.isFinite(p.medianF0Hz) || bins(p).length);
  const p = measured.reduce((best,q) => bins(q).length>bins(best).length ? q : best);
  const points = bins(p);
  if (points.length >= 2) {
    const a=points[0], b=points.at(-1);
    const change = b.hz === a.hz ? '两个位置的测量值相同' : '靠后的测量位置更'+(b.hz>a.hz ? '高' : '低');
    return '你在'+where(p)+'的有声部分有可辨的音高。按时间分成五段，第 '+(a.i+1)+' 段约 '+a.hz+' Hz，第 '+(b.i+1)+' 段约 '+b.hz+' Hz，'+change+'。如果想让声调走向更清楚，在舒服的音区轻哼这一小段的走向，再带回原词。回听这两处，听元音的起落是否容易分辨。';
  }
  const description = points.length ? '五段里只测到第 '+(points[0].i+1)+' 段约 '+points[0].hz+' Hz' : '可信帧的基频中位数约为 '+p.medianF0Hz+' Hz';
  return where(p)+description+'。回听这段时，只能定位部分音高。若想练清楚起落，先在舒服的音区哼出原词的声调，然后按同样走向说出原词。';
}

/** 周期性描述被检出的周期片段，听感留给听者核对。 */
function voiceQuality(parts, where) {
  const periodic = parts.filter(p => Number.isFinite(p.periodicity));
  const p = periodic.reduce((a,b) => (b.voicedCoverage ?? 0)>(a.voicedCoverage ?? 0) ? b : a);
  const coverage = Number.isFinite(p.voicedCoverage) ? '，约 '+Math.round(p.voicedCoverage*100)+'% 的活动时间检出了基频' : '';
  return '你说到'+where(p)+'时，有一段元音能持续振动。可信帧的周期性中位数为 '+p.periodicity+coverage+'。回听这一段从起音到元音，留意你想不想让两者接得更平顺。可以轻哼一个「嗯」，同一口气接到原词的元音，听中间有没有突然断开。';
}

/** 旧版摘要可能仅有整段统计，点评只引用它实际支持的范围。 */
function wholeTake(take) {
  const hz = take.detectedMedianF0Hz ?? take.medianF0Hz;
  if (Number.isFinite(hz)) return '这遍检出的有声帧基频中位数约为 '+hz+' Hz。只有整段统计，无法定位到需要调整的字。若想找到自己容易保持的音区，轻哼一声「嗯」后顺势说出原句开头，听说话是否和哼声一样轻松。';
  if (Number.isFinite(take.rmsDbfs)) return '这遍的录音相对电平为 '+take.rmsDbfs+' dBFS。回听整句可以核对声音是否录清，现有摘要缺少能定位到字的读数。';
  return '这份摘要缺少可用的声学读数。可以先回放原音，确认是否录到了要听的声音。';
}

/** 用与正式请求相同的方向判定、字界来源和原始秒数生成单遍点评。 */
export function previewObservation(observations) {
  const take=observations?.current;
  if (!take) return '本轮没有录音测量。';
  const parts=listeningParts(take);
  const supported=listeningDirections(take);
  const requested=observations.focus;
  if (requested === 'pitch' && !supported.includes('pitch') &&
      Number.isFinite(take.detectedMedianF0Hz ?? take.medianF0Hz)) return wholeTake(take);
  const focus = supported.includes(requested) ? requested : supported[0];
  const limit = requested && !supported.includes(requested) ? '本遍缺少可定位的'+PRACTICE_FOCUS[requested]+'读数。' : '';
  const where = p => (p.char ? (['candidate','partial'].includes(take.alignmentStatus) ? '估算的' : '')+'「'+p.char+'」' : '区段')+
    '（'+p.startSec.toFixed(2)+'–'+p.endSec.toFixed(2)+' 秒）';
  if (!focus) return limit+(parts.length && parts.every(p=>p.playbackOnly) ? rhythm(parts,where) : wholeTake(take));
  return limit+({ timbre, rhythm, pitch, voiceQuality })[focus](parts,where);
}
