import { listeningDetails, listeningDirections, listeningParts, PRACTICE_FOCUS } from '../../lambda-functions/gemini-proxy/assistantListening.mjs';
import { VOICE_MATERIALS } from '../../lambda-functions/gemini-proxy/assistantMaterials.mjs';
import { selfReportText } from '../utils/guidedVoicePractice.js';
export { ASSISTANT_EXERCISES as EXERCISES } from '../../lambda-functions/gemini-proxy/assistantExercises.mjs';

export const SKILLS = [
  {id:'sentence_analysis', label:'分析一句话'},
  {id:'interactive_test', label:'交互式嗓音测试'},
  {id:'exercise_recommendation', label:'推荐练习卡'},
  {id:'interactive_practice', label:'交互式练习'},
  {id:'plan_management', label:'管理练习计划'},
  {id:'today_practice', label:'开始或继续今天的练习'}
];

export function localDay() {
  const now = new Date();
  return [now.getFullYear(), String(now.getMonth()+1).padStart(2,'0'), String(now.getDate()).padStart(2,'0')].join('-');
}

/** 统一给点评和推荐提供同一遍的测量。部分有声只报告实际检出的音高。 */
export function measuredEvidence(sample, material) {
  const {quality, summary, alignment} = sample;
  const values = {rmsDbfs:summary.rmsDbfs, voicedCoverage:quality.voicedCoverage};
  for (const [key, value] of Object.entries({durationSec:sample.durationSec, longestVoicedSec:summary.longestVoicedSec,
    voicedSec:summary.voicedSec})) {
    if (Number.isFinite(value)) values[key] = value;
  }
  if (quality.usable && Number.isFinite(summary.medianF0Hz)) {
    if (quality.pitchComparable) {
      values.medianF0Hz = summary.medianF0Hz;
      const {p10F0Hz, p90F0Hz} = summary;
      if (p10F0Hz >= 25 && p10F0Hz <= values.medianF0Hz && p90F0Hz >= values.medianF0Hz && p90F0Hz <= 1500) {
        Object.assign(values, {p10F0Hz, p90F0Hz});
      }
    } else if (Number.isFinite(summary.voicedSec)) values.detectedMedianF0Hz = summary.medianF0Hz;
  }
  if (material?.syllables?.length && alignment?.status) {
    values.alignmentStatus = alignment.status;
    if (material.syllables.length > 1) values.expectedBoundaries = material.syllables.length - 1;
    if (Array.isArray(alignment.candidateBoundarySec)) values.candidateBoundaries = alignment.candidateBoundarySec.length;
  }
  if (material && (quality.signalUsable ?? quality.usable)) {
    const words = sample.syllables;
    const details = words?.length ? {syllables:words.map(word => ({...word, pitchMissing:word.pitchEvidence?.reason}))} :
      sample.replaySegments?.length ? {replaySegments:sample.replaySegments} : {};
    Object.assign(values, listeningDetails({...values, ...details}, material.id));
  }
  return values;
}

/** 低基频覆盖仅影响音高任务，朗读允许使用录音中独立成立的局部证据。 */
export function voiceSupportedTake(analysis) {
  if (!analysis) return false;
  return Boolean(analysis.quality.usable || (analysis.quality.signalUsable &&
    listeningDirections({...analysis, alignmentStatus:analysis.alignment?.status}).length));
}

/** 只有活动电平时也可问助手怎样回听，完成练习和选卡须有独立的发声依据。 */
export function reviewableTake(analysis) {
  return voiceSupportedTake(analysis) || Boolean(analysis?.quality.signalUsable && listeningParts(analysis).length >= 2);
}

export const effortLabels = {easy:'轻松', some:'稍费力', high:'很费力', pain:'疼痛'};
export const preferenceLabels = {previous:'更喜欢上一遍', current:'更喜欢这一遍', same:'两遍差不多', undecided:'暂时听不出偏好'};

/** 明确选择才是自评。回听偏好属于当前这一对录音。 */
export function chosenRatings(effort, preference) {
  return {...(Object.hasOwn(effortLabels, effort) ? {effort} : {}),
    ...(Object.hasOwn(preferenceLabels, preference) ? {preference} : {})};
}

/** 只用用户确实选过的选项生成可见消息。 */
export function ratingsText({effort, preference}) {
  return (effortLabels[effort] ? '这遍读起来' + effortLabels[effort] + '。' : '') +
    (preferenceLabels[preference] ? '回听两遍后的感受是「' + preferenceLabels[preference] + '」。' : '');
}

/** 用卡片的目标、自评和本轮测量请求嗓音指导，已有同句对照时一起使用。 */
export function recordingReviewMessage(observations, { practice = false, selfReport } = {}) {
  const material = VOICE_MATERIALS.find(m => m.id === observations.materialId);
  const focus = PRACTICE_FOCUS[observations.focus];
  const intro = '我读了「'+(material?.text || observations.materialId)+'」。'+(focus ? '这次想听'+focus+'。' : '')+
    ratingsText(observations)+selfReportText(selfReport);
  const comparison = observations.previous ? '请也对照已有的上一遍。' : '';
  return intro+comparison+'请点评我说这句话时的嗓音。结合'+(practice ? '这项练习的目标' : '我的目标和实测')+
    '，说说哪里已经做到了，哪里最值得调整。给我一个现在能试的小练习，指出回听哪里、怎样听出差别。';
}

export function numberText(value, digits = 0) {
  return Number.isFinite(value) ? value.toFixed(digits) : '—';
}
