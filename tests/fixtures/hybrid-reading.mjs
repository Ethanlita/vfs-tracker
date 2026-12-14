/** @file 由合成朗读的生成时钟构造两份模型输出，不加载权重或使用真人录音。 */
import { VOICE_MATERIALS } from '../../lambda-functions/gemini-proxy/assistantMaterials.mjs';
import { connectedReading } from './connected-reading.mjs';

/**
 * 生成含连读组和频谱候选的固定短句。粗时间戳按 80 毫秒取整。
 * @param {string} id 固定朗读材料编号
 * @returns {{pcm:Float32Array, rate:number, models:object}} 原音及对应的细、粗时钟
 */
export function hybridReading(id = 'wuxi') {
  const {pcm, rate, spans} = connectedReading(id, {indistinct:true, changingFlank:true});
  const labels = VOICE_MATERIALS.find(m => m.id === id).syllables;
  const models = {
    charsiuWords:spans.map(([a,b],i) => [a,b,labels[i].char]),
    qwenMs:spans.flat().map(t => Math.round(t / .08) * 80),
  };
  return {pcm, rate, models};
}
