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

export function numberText(value, digits = 0) {
  return Number.isFinite(value) ? value.toFixed(digits) : '—';
}
