/** @file 将本地练声分析交给可取消的 Worker，保留原录音以便回听或另行授权提交。 */
import { analyzeVoiceSample } from './voiceAssistantAcoustics.js';

function abortError() {
  return new DOMException('本次录音分析已取消', 'AbortError');
}

/**
 * 为每轮创建独立 worker，取消或响应后及时释放；复制输入以保留主线程的 A/B 音轨。
 * 没有 Worker 的环境仍可执行同一份纯函数。参数与 analyzeVoiceSample 一致。
 * @param {Float32Array} samples 单声道 PCM
 * @param {number} sampleRate 采样率（Hz）
 * @param {string} materialId 练习材料标识
 * @param {object} options 手动标记、同句参考或本机模型增强请求
 * @param {AbortSignal} [signal] 本次读取／计算的取消信号
 * @param {Function} [onProgress] 模型加载和对齐状态
 * @returns {Promise<object>} 包含声学指标及分字区间的版本化结果
 */
export function analyzeVoiceSampleInWorker(samples, sampleRate, materialId, options = {}, signal, onProgress) {
  if (signal?.aborted) return Promise.reject(abortError());
  if (typeof Worker === 'undefined') {
    return Promise.resolve().then(() => {
      if (signal?.aborted) throw abortError();
      if (options.refine) throw Error('此浏览器无法在后台运行字界模型。');
      return analyzeVoiceSample(samples, sampleRate, materialId, options);
    });
  }
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('../audio/voice-assistant-analysis-worker.js', import.meta.url), { type: 'module' });
    function cleanup() {
      worker.terminate();
      signal?.removeEventListener('abort', abort);
    }
    function abort() {
      cleanup();
      reject(abortError());
    }
    signal?.addEventListener('abort', abort, { once: true });
    worker.onmessage = ({ data }) => {
      if (typeof data?.progress === 'string') { onProgress?.(data.progress); return; }
      cleanup();
      if (data?.ok) resolve(data.result);
      else {
        const error = new Error(data?.message || '本次录音分析失败');
        error.name = data?.name || 'Error';
        reject(error);
      }
    };
    worker.onerror = () => {
      cleanup();
      reject(new Error('无法运行本地声音分析，请重新打开页面后重试'));
    };
    worker.onmessageerror = () => {
      cleanup();
      reject(new Error('无法读取本次声音分析结果'));
    };
    try {
      worker.postMessage({ samples, sampleRate, materialId, options });
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}
