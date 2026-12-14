/** @file 在浏览器后台线程分析 PCM，未向服务器发送录音。 */
import { analyzeVoiceSample, VOICE_MATERIALS } from '../utils/voiceAssistantAcoustics.js';

self.onmessage = async ({ data }) => {
  try {
    const {samples, sampleRate, materialId, options} = data;
    if (options.refine) {
      const material = VOICE_MATERIALS.find(m => m.id === materialId && m.kind === 'sentence');
      if (!material) throw Error('请选择固定短句。');
      // 只有需要补全字界时才加载推理引擎。终止当前 Worker 会同时取消下载和推理。
      const {alignRecording} = await import('./voiceAlignmentInference.js');
      options.modelTimes = await alignRecording(samples, sampleRate, material, options.refine,
        progress => self.postMessage({progress}));
    }
    const result = analyzeVoiceSample(samples, sampleRate, materialId, options);
    self.postMessage({ ok: true, result });
  } catch (error) {
    self.postMessage({ ok: false, name: error.name, message: error.message });
  }
};
