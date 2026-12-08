/**
 * @file 根据已授权的本轮测量或近期本人记录，为模型准备可引用的练习依据。
 * 采样与暂停由程序直接返回；有依据时只接受模型从审核库选出的一张卡。
 */
import { ASSISTANT_EXERCISES } from './assistantExercises.mjs';
import { listeningDirections, PRACTICE_FOCUS } from './assistantListening.mjs';
import { VOICE_MATERIALS } from './assistantMaterials.mjs';

const eventTypes = ['self_test','self_practice','voice_training','hospital_test'];
const stopped = effort => ['high','pain'].includes(effort);
const hz = value => Number.isFinite(value) && value >= 25 && value <= 1500;
const covered = value => Number.isFinite(value) && value >= 0.75 && value <= 1;
// 与本地质量门槛一致。覆盖分母为有效声音时长，不含已排除的静音。
const minDetectedCoverage = 0.28;
const minVoicedSec = 0.07;
const clean = (value, max) => typeof value === 'string' ? value.trim().slice(0,max) : '';
const materials = new Map(VOICE_MATERIALS.map(m => [m.id,m.text]));
materials.set('free','自由表达');
materials.set('scale','舒适音阶');
const tasks = new Map(Object.entries({reading:'朗读',spontaneous:'自由说话',sustained:'持续元音',quick:'快速测试'}));
const sampleAction = {type:'skill',skill:'sentence_analysis',label:'一句话嗓音分析',forRecommendation:true};

/**
 * 只接受同一测量内包围中位数的 P10 / P90。这个跨度描述已检出的帧，不表示完整音域或逐字声调。
 * @param {number} low 第十分位频率。
 * @param {number} median 中位频率。
 * @param {number} high 第九十分位频率。
 * @returns {object} 经核对的分位频率和半音跨度；缺测或顺序错误时留空。
 */
function spread(low, median, high) {
  if (!hz(low) || !hz(median) || !hz(high) || low > median || median > high) return {};
  return {p10F0Hz:low,p90F0Hz:high,spanSemitones:Math.round(120 * Math.log2(high/low))/10};
}

/**
 * 取最近一次可靠的发声测量。优先识别助手轮次，也接受明确标为可靠的快测和有覆盖的完整报告。
 * @param {object} row 已按本人、日期和类型过滤的单条记录。
 * @returns {object|undefined} 供推荐使用的数值与统计口径；手工录入医院值保留其来源。
 */
function historicalMeasurement(row) {
  const d = row.details || {};
  const rounds = Array.isArray(d.rounds) && d.rounds.length ? d.rounds.filter(r => r.usable === true).reverse() : [d];
  for (const round of rounds) {
    const m = round.metrics;
    if (hz(m?.f0MedianHz) && covered(m.coverage) && round.materialId && round.algorithmVersion) {
      return {materialId:round.materialId,algorithmVersion:round.algorithmVersion,hz:m.f0MedianHz,coverage:m.coverage,
        ...spread(m.f0P10Hz,m.f0MedianHz,m.f0P90Hz),
        rmsDbfs:Number.isFinite(m.relativeLevelDb) && m.relativeLevelDb >= -140 && m.relativeLevelDb <= 0 ? m.relativeLevelDb : undefined,
        statistic:'已检出帧的基频中位数',limits:'历史记录仅保留整体覆盖，不能据此判断句内某处的音高。'};
    }
  }
  const meta = d.f0Measurement;
  if (meta?.reliable === true && hz(d.fundamentalFrequency)) {
    return {materialId:meta.material,task:meta.task,algorithmVersion:meta.algorithmVersion,hz:d.fundamentalFrequency,
      statistic:meta.statistic === 'median' ? '基频中位数' : meta.statistic === 'mean' ? '基频均值' : '记录的基频',
      coverage:covered(meta.coverage) ? meta.coverage : undefined,
      limits:meta.material && meta.material !== 'unspecified' ? undefined : '这条记录没有注明录音材料。'};
  }
  for (const task of ['reading','spontaneous','sustained']) {
    const m = d.taskMeasures?.[task];
    if (hz(m?.f0_stats?.median) && covered(m.voiced_ratio)) {
      return {task,algorithmVersion:d.taskMeasures.measurement_version,hz:m.f0_stats.median,coverage:m.voiced_ratio,statistic:'基频中位数'};
    }
  }
  if (row.type === 'hospital_test' && hz(d.fundamentalFrequency)) {
    return {hz:d.fundamentalFrequency,statistic:'记录的基频',limits:'这个医院测试值由用户录入，材料和有声覆盖未经核实。'};
  }
}

/**
 * 优先使用本轮测量，信号不足也保留其优先级。否则只从账号内近期事件提取必要字段。
 * @param {object} turn 已校验的请求。
 * @param {Function} read 带当前账号权限的只读查询。
 * @returns {Promise<object>} 本轮准备好的 evidence、sample 或 pause 状态。
 */
export async function prepareRecommendation(turn, read) {
  const obs = turn.observations;
  if (obs) {
    if (stopped(obs.effort)) return {status:'pause',effort:obs.effort};
    const {current, previous} = obs;
    const comparable = hz(current.medianF0Hz) && covered(current.voicedCoverage);
    const partial = hz(current.detectedMedianF0Hz) && current.voicedCoverage >= minDetectedCoverage &&
      current.voicedCoverage <= 1 && current.voicedSec >= minVoicedSec;
    const directions = listeningDirections(current);
    if (!comparable && !partial && !directions.length) return {status:'sample',source:'current',coverage:current.voicedCoverage};
    const evidence = {id:'current',source:'本轮采样',materialId:obs.materialId,materialText:materials.get(obs.materialId),algorithmVersion:obs.algorithmVersion,
      coverage:current.voicedCoverage,rmsDbfs:current.rmsDbfs,effort:obs.effort,preference:obs.preference,
      ...(comparable || partial ? {hz:comparable ? current.medianF0Hz : current.detectedMedianF0Hz,
        statistic:comparable ? '基频中位数' : '已检出帧的基频中位数'} : {}),
      ...(directions.length ? {directions} : {}), ...(obs.focus ? {focus:obs.focus} : {})};
    // 从已校验的上下文复用与普通点评相同的原句位置和局部读数。
    for (const key of ['durationSec','voicedSec','longestVoicedSec','alignmentStatus','expectedBoundaries','candidateBoundaries','syllables','replaySegments']) {
      if (current[key] !== undefined) evidence[key] = current[key];
    }
    if (comparable) {
      Object.assign(evidence,spread(current.p10F0Hz,current.medianF0Hz,current.p90F0Hz));
      if (previous && hz(previous.medianF0Hz) && covered(previous.voicedCoverage)) evidence.previous = {
        ...previous,...spread(previous.p10F0Hz,previous.medianF0Hz,previous.p90F0Hz)};
    } else if (partial) {
      evidence.limits = '音高只覆盖部分发声，整句的跨遍音高差仍需另行核对。';
    }
    if (previous && !evidence.previous && listeningDirections(previous).length) {
      // 两遍可以核对局部时长、相对电平或同一元音，整段音高比较仍须两遍均达标。
      const {syllables,replaySegments,alignmentStatus,durationSec} = previous;
      evidence.previous = {syllables,replaySegments,alignmentStatus,durationSec};
    }
    return {status:'choose',evidence:[evidence]};
  }
  const start = new Date(turn.today+'T12:00:00Z');
  start.setUTCDate(start.getUTCDate()-29);
  const scope = {from:start.toISOString().slice(0,10),to:turn.today,limit:50};
  let rows;
  try {
    const history = await read('events.query',{...scope,types:eventTypes,timeZone:turn.zone});
    if (!Array.isArray(history?.events)) throw Error('invalid_history_result');
    rows = history.events;
  } catch {
    throw Object.assign(new Error('recommendation_history_unavailable'),{code:'recommendation_history_unavailable',status:503});
  }
  // 同日事件以 ID 排序。旧的不适记录提示核对今天的状态，不作为今天继续不适的依据。
  const lastStop = rows.find(row => row.date === rows[0]?.date && stopped(row.details?.effort));
  if (lastStop) {
    if (lastStop.date === turn.today) return {status:'pause',effort:lastStop.details.effort,date:lastStop.date};
    return {status:'sample',source:'after_discomfort',date:lastStop.date,effort:lastStop.details.effort};
  }
  const evidence = [];
  for (const row of rows) {
    if (stopped(row.details?.effort)) continue;
    const sample = historicalMeasurement(row);
    if (!sample) continue;
    const d = row.details;
    evidence.push({id:'recent-'+(evidence.length+1),source:'近期记录',date:row.date,eventType:row.type,...sample,
      effort:['some','easy'].includes(d.effort) ? d.effort : undefined,
      preference:['previous','current','same','undecided','A','B'].includes(d.preference) ? d.preference : undefined,
      exerciseId:ASSISTANT_EXERCISES.some(c => c.id === d.exerciseId) ? d.exerciseId : undefined});
    if (evidence.length === 3) break;
  }
  return evidence.length ? {status:'choose',scope,evidence} : {status:'sample',source:'history',scope,checked:rows.length};
}

/**
 * 为没有可用测量或需要休息的情况构造无需模型的响应。
 * @param {object} state 近期依据检查结果。
 * @returns {object|null} 可显示的回复和动作，或 null 表示等待模型选卡。
 */
export function guidanceFor(state) {
  if (state.status === 'pause') {
    const when = state.date ? state.date+' 的最近记录' : '这次';
    return {reply:when+'标记了'+(state.effort === 'pain' ? '疼痛' : '很费力')+'。先暂停发声、休息。等到说话舒服时，再用一段新的短句重新评估。',actions:[]};
  }
  if (state.status !== 'sample') return null;
  if (state.source === 'after_discomfort') return {
    reply:state.date+' 的记录里，你标记了'+(state.effort === 'pain' ? '疼痛' : '很费力')+'。今天说话如果已经舒服，可以用卡片读一句，按这次状态推荐。如果仍然不舒服，先休息。',
    actions:[{...sampleAction}]};
  let why = '近 30 天没有找到测试或练习记录。';
  if (state.source === 'current') {
    why = Number.isFinite(state.coverage) && state.coverage < minDetectedCoverage
      ? '有效声音中检出可信基频的比例为 '+Number((state.coverage*100).toFixed(1))+'%，也没有可定位的节奏或音色测量。'
      : '这遍还没有可定位的音色、节奏或可靠音高测量。';
  }
  else if (state.checked) why = '查看了近 30 天中最近的 '+state.checked+' 条测试和练习记录，还缺少适合这次推荐的声音测量。';
  return {reply:why+'请用日常音量读卡片里的短句。录好后可以用这次测量选一张练习卡。',actions:[{...sampleAction}]};
}

/**
 * 仅在卡片、证据引用、原因和复测方式齐全时返回一条可执行推荐。
 * @param {object} args 模型提交的结构化参数。
 * @param {object} state 本轮已实际交给模型的证据。
 * @returns {object|null} 推荐卡片与有出处的回复，或 null 表示需要模型纠正。
 */
export function selectExercise(args, state) {
  const evidence = state.evidence?.find(e => e.id === args.evidenceId);
  const card = ASSISTANT_EXERCISES.find(c => c.id === args.cardId);
  const reason = clean(args.reason,320), nextCheck = clean(args.nextCheck,220);
  if (!card || !evidence || !reason || !nextCheck) return null;
  const source = evidence.date ? evidence.date+' 的'+({hospital_test:'医院测试',self_test:'自测',self_practice:'练习',voice_training:'训练'}[evidence.eventType] || '记录') : '本轮采样';
  const material = materials.get(evidence.materialId) || tasks.get(evidence.task);
  const sampleName = source+(material ? '（'+material+'）' : '');
  const local = evidence.syllables?.length ? evidence.syllables.length+' 个字' : (evidence.replaySegments?.length || 0)+' 个活动区段';
  const describePitch = Number.isFinite(evidence.hz) && (!evidence.directions?.some(direction => direction !== 'pitch') || evidence.focus === 'pitch');
  const basis = describePitch ? sampleName+'的'+evidence.statistic+'约 '+Math.round(evidence.hz)+' Hz' :
    sampleName+'中有 '+local+'可以回听'+(evidence.focus ? '，本轮关注'+PRACTICE_FOCUS[evidence.focus] : '');
  const coverage = describePitch && Number.isFinite(evidence.coverage) ? '，有声覆盖约 '+Math.round(evidence.coverage*100)+'%' : '';
  const range = describePitch && Number.isFinite(evidence.spanSemitones) ? '，P10–P90 为 '+Math.round(evidence.p10F0Hz)+'–'+Math.round(evidence.p90F0Hz)+' Hz（约 '+evidence.spanSemitones+' 个半音）' : '';
  return {reply:basis+coverage+range+'。'+(describePitch ? evidence.limits || '' : '')+'推荐「'+card.title+'」。'+reason+'\n\n下一遍可以这样核对：'+nextCheck,
    actions:[{type:'skill',skill:'interactive_practice',cardId:card.id,label:card.title}]};
}
