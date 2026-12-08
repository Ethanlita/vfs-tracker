/** @file 本机试玩的示范点评。描述本遍已测到的特点，供听者在同一份原音中核对。 */
import { listeningDirections, listeningParts, PRACTICE_FOCUS } from '../../../lambda-functions/gemini-proxy/assistantListening.mjs';

const duration = p => p.endSec - p.startSec;
const spectralMetrics = [
  ['f2Hz','第二共振峰','Hz'], ['f1Hz','第一共振峰','Hz'], ['f3Hz','第三共振峰','Hz'], ['highLowBandDb','高低频带能量比','dB'],
];

/** 音色优先选本遍有同一读音且量到同一指标的两处，否则描述一处实际频谱。 */
function timbre(parts, where) {
  for (const [key,label,unit] of spectralMetrics) {
    const measured = parts.filter(p => p.pinyin && Number.isFinite(p[key]));
    for (const [i,a] of measured.entries()) {
      const b = measured.slice(i+1).find(p => p.pinyin === a.pinyin);
      if (b) return where(a)+'和'+where(b)+'读音相同，'+label+'分别约为 '+a[key]+' 和 '+b[key]+' '+unit+'。回听这两处，留意同一个元音的明暗是否相近。';
    }
  }
  const p = parts.find(p => Number.isFinite(p.highLowBandDb));
  if (p) {
    const balance = p.highLowBandDb === 0 ? '两个频带的能量接近' :
      '高频带能量比低频带'+(p.highLowBandDb > 0 ? '高' : '低')+'约 '+Math.abs(p.highLowBandDb)+' dB';
    return where(p)+'的周期声片段里，'+balance+'。回听这个位置，留意声音里低沉的底色和明亮的成分各有多突出。';
  }
  const part = parts.find(p => spectralMetrics.some(([key]) => Number.isFinite(p[key])));
  const [key,label,unit] = spectralMetrics.find(([key]) => Number.isFinite(part[key]));
  return where(part)+'的'+label+'约为 '+part[key]+' '+unit+'。这里测到了一处共振峰，可以对着原音听一听这个位置的音色。';
}

/** 比较本遍时长差异最大的一对相邻已测区段；未分字时只引用时间。 */
function rhythm(parts, where) {
  if (parts.length === 1) return where(parts[0])+'持续约 '+duration(parts[0]).toFixed(2)+' 秒，相对电平为 '+parts[0].rmsDbfs+' dBFS。回听从起音到收尾的节奏。';
  const difference = i => Math.abs(duration(parts[i])-duration(parts[i-1]));
  let end = 1;
  for (let i=2; i<parts.length; i++) if (difference(i)>difference(end)) end=i;
  const a=parts[end-1], b=parts[end];
  const lengths=where(a)+'约 '+duration(a).toFixed(2)+' 秒，'+where(b)+'约 '+duration(b).toFixed(2)+' 秒。';
  if (difference(end) < 0.01) return lengths+'两处时长接近，测得的边界之间相隔约 '+(b.startSec-a.endSec).toFixed(2)+' 秒。连起来回听它们的衔接。';
  const longer=duration(b)>duration(a) ? '后一个' : '前一个';
  return lengths+longer+'多持续了约 '+difference(end).toFixed(2)+' 秒。连起来回听这两处，听听节奏在哪里拉长。';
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
    return where(p)+'按时间分成五段，第 '+(a.i+1)+' 段约 '+a.hz+' Hz，第 '+(b.i+1)+' 段约 '+b.hz+' Hz，'+change+'。回听这段声音，留意这两个位置的高低。';
  }
  const description = points.length ? '五段里只测到第 '+(points[0].i+1)+' 段约 '+points[0].hz+' Hz' : '可信帧的基频中位数约为 '+p.medianF0Hz+' Hz';
  return where(p)+description+'。可以在这里回听音高，现有读数只覆盖局部。';
}

/** 周期性描述被检出的周期片段，听感留给听者核对。 */
function voiceQuality(parts, where) {
  const periodic = parts.filter(p => Number.isFinite(p.periodicity));
  const p = periodic.reduce((a,b) => (b.voicedCoverage ?? 0)>(a.voicedCoverage ?? 0) ? b : a);
  const coverage = Number.isFinite(p.voicedCoverage) ? '，约 '+Math.round(p.voicedCoverage*100)+'% 的活动时间检出了基频' : '';
  return where(p)+'里有一段规律重复的声音。可信帧的周期性中位数为 '+p.periodicity+coverage+'。从这段开头听到中间，留意起音时有没有气流声、声音在哪里开始连贯。';
}

/** 旧版摘要可能仅有整段统计，点评只引用它实际支持的范围。 */
function wholeTake(take) {
  const hz = take.detectedMedianF0Hz ?? take.medianF0Hz;
  if (Number.isFinite(hz)) return '这遍检出的有声帧基频中位数约为 '+hz+' Hz。现有摘要只能描述这些帧的音高，无法把该值定位到某个字。';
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
  if (!focus) return limit+wholeTake(take);
  const where = p => (p.char ? (take.alignmentStatus === 'candidate' ? '估算的' : '')+'「'+p.char+'」' : '区段')+
    '（'+p.startSec.toFixed(2)+'–'+p.endSec.toFixed(2)+' 秒）';
  return limit+({ timbre, rhythm, pitch, voiceQuality })[focus](parts,where);
}
