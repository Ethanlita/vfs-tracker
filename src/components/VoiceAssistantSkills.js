export const EXERCISES = [
  {id:'anchor-ab', title:'同一句，选自己喜欢的听感', materialId:'map', cue:'用日常音量读两遍。回听「递给你」，选更接近自己目标的一遍。'},
  {id:'word-contrast', title:'从轻哼回到「递给你」', materialId:'map', cue:'轻轻哼一下 m，接「咪」，再用刚才舒服的感觉说整句话，保留「递」的四声。'},
  {id:'phrase-focus', title:'用「衣」接回短句', materialId:'map', cue:'像说「衣服」一样说「衣」。接着把原句说给一位朋友听，回听「递」是否轻松自然。'},
  {id:'resonance', title:'轻哼与元音共鸣', materialId:'i', cue:'用舒服的音高自然说一次「衣」。下一遍轻轻哼 m，接「咪」，再去掉 m 录下「衣」。比较两遍的音色。'},
  {id:'closure', title:'轻松起音', materialId:'a', cue:'用平时说话的音量轻声说「啊」。下一遍保持音量，试一次清楚、舒服的起音；回听你更喜欢哪遍。'},
  {id:'transfer-read', title:'换一句，复现目标音色', materialId:'address', cue:'回想喜欢的听感，放下图表，自然说「把地址发给我吧」。回听「地」的四声。'},
  {id:'transfer-free', title:'无提示自由表达', materialId:'free', cue:'想象在给朋友发语音，用自己的话说一句日常请求。再听听是否接近你喜欢的声音。'},
  {id:'scale', title:'舒适音区的音阶练习', materialId:'scale', cue:'从舒服的音高轻轻哼唱短音阶，上下各走一次。需要示范音时打开音阶工具。'}
];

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
