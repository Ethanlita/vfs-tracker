/** @file 在浏览器后台线程分析 PCM，未向服务器发送录音。 */
import { analyzeVoiceSample } from '../utils/voiceAssistantAcoustics.js';

self.onmessage = ({ data }) => {
  try {
    const result = analyzeVoiceSample(data.samples, data.sampleRate, data.materialId, data.options);
    self.postMessage({ ok: true, result });
  } catch (error) {
    self.postMessage({ ok: false, name: error.name, message: error.message });
  }
};
