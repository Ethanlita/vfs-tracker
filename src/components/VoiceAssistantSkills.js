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

export function measuredEvidence(sample) {
  return {medianF0Hz:sample.quality.pitchComparable ? sample.summary.medianF0Hz : null,rmsDbfs:sample.summary.rmsDbfs,voicedCoverage:sample.quality.voicedCoverage};
}

/**
 * 选练习卡可以参考一遍录音中实际检出的基频。只有适合比较的整段才分享音高分位数。
 * @param {object} sample 本地分析结果。
 * @returns {object} 可发送给推荐服务的测量摘要。
 */
export function recommendationMetrics(sample) {
  const values = measuredEvidence(sample);
  const { medianF0Hz, voicedSec, p10F0Hz, p90F0Hz } = sample.summary;
  if (sample.quality.pitchComparable === true) {
    if (Number.isFinite(p10F0Hz) && Number.isFinite(p90F0Hz) && Number.isFinite(medianF0Hz) &&
        p10F0Hz >= 25 && p10F0Hz <= medianF0Hz && medianF0Hz <= p90F0Hz && p90F0Hz <= 1500) {
      return { ...values, p10F0Hz, p90F0Hz };
    }
  } else if (sample.quality.usable === true && Number.isFinite(medianF0Hz) && Number.isFinite(voicedSec)) {
    return { ...values, detectedMedianF0Hz: medianF0Hz, voicedSec };
  }
  return values;
}

export function numberText(value, digits = 0) {
  return Number.isFinite(value) ? value.toFixed(digits) : '—';
}
