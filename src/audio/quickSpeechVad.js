/**
 * 本地 WebRTC/libfvad 模式 2。按 10 ms 判断语音，独立于 RMS 和 Pitchy。
 * 支持的原生采样率直接送入引擎，其他采样率先低通，再按时间比例转换。
 */
export const SPEECH_DETECTOR = 'webrtc-libfvad-mode2-10ms-v1';

/** 仅从同源的 Vite/PWA 静态资产加载，不传出 PCM。 */
export async function loadQuickSpeechVad() {
  const url = new URL('./libfvad.wasm', import.meta.url);
  const response = await fetch(url);
  if (!response.ok) throw new Error('无法加载语音检测资源');
  const { instance } = await WebAssembly.instantiate(await response.arrayBuffer());
  return instance.exports;
}

/** 四阶 Butterworth 的一个二阶节，抑制非原生采样率转换时的带外混叠。 */
function lowPassSection(rate, q) {
  const angle = 2 * Math.PI * 3400 / rate;
  const cos = Math.cos(angle);
  const a0 = 1 + Math.sin(angle) / (2 * q);
  const b0 = (1 - cos) / (2 * a0);
  const a1 = -2 * cos / a0;
  const a2 = (2 - a0) / a0;
  let z1 = 0;
  let z2 = 0;
  return sample => {
    const out = b0 * sample + z1;
    z1 = 2 * b0 * sample - a1 * out + z2;
    z2 = b0 * sample - a2 * out;
    return out;
  };
}

/** 将 PCM 按原始音频时钟交给 libfvad，汇总完整窗口和语音区间。 */
export function createQuickSpeechVad(lib, sampleRate, originFrame) {
  const native = [8000, 16000, 32000, 48000].includes(sampleRate);
  const rate = native ? sampleRate : (sampleRate >= 16000 ? 16000 : 8000);
  const frameSize = rate / 100;
  const handle = lib.fvad_new();
  if (!handle) throw new Error('无法创建语音检测器');
  const pointer = lib.malloc(frameSize * 2);
  if (!pointer) { lib.fvad_free(handle); throw new Error('无法创建语音采样缓冲区'); }
  const pcm = new Int16Array(lib.memory.buffer, pointer, frameSize);
  let closed = false;
  let expected = null;
  let used = 0;
  let remaining = 0;
  let weighted = 0;
  let segmentStart = 0;
  let segmentFrames = 0;
  let analyzedFrames = 0;
  let speechFrames = 0;
  let filters;
  const intervals = [];

  /** 声音中断后丢弃残窗并重置噪声模型、重采样相位和时间锚点。 */
  function reset(firstFrame) {
    lib.fvad_reset(handle);
    if (lib.fvad_set_sample_rate(handle, rate) || lib.fvad_set_mode(handle, 2)) {
      throw new Error('设置语音检测参数失败');
    }
    used = 0;
    remaining = 0;
    weighted = 0;
    segmentFrames = 0;
    segmentStart = (firstFrame - originFrame) / sampleRate;
    if (!native) filters = [lowPassSection(sampleRate, 0.5411961), lowPassSection(sampleRate, 1.306563)];
  }

  /** 有声或无声辅音均可被 VAD 判为语音；完整数字静音不延长语音时长。 */
  function consume(sample) {
    const v = Math.max(-1, Math.min(1, sample));
    pcm[used++] = Math.round(v * (v < 0 ? 32768 : 32767));
    if (used !== frameSize) return;
    const decision = lib.fvad_process(handle, pointer, frameSize);
    if (decision < 0) throw new Error('语音活动检测失败');
    const start = segmentStart + segmentFrames / 100;
    const end = segmentStart + (segmentFrames + 1) / 100;
    if (decision === 1 && pcm.some(value => value !== 0)) {
      speechFrames++;
      const previous = intervals[intervals.length - 1];
      if (previous && Math.abs(previous.end - start) < 1e-7) previous.end = end;
      else intervals.push({ start, end });
    }
    segmentFrames++;
    analyzedFrames++;
    used = 0;
  }

  return {
    addWindow(firstFrame, samples) {
      if (closed || !samples.length) return;
      if (expected !== firstFrame) reset(firstFrame);
      expected = firstFrame + samples.length;
      for (const sample of samples) {
        if (native) { consume(sample); continue; }
        const filtered = filters[1](filters[0](sample));
        let weight = rate;
        // 使用整数比例累加，长录音和非整除的 44.1 kHz 均不会漂移。
        while (weight > 0) {
          const take = Math.min(weight, sampleRate - remaining);
          weighted += filtered * take;
          remaining += take;
          weight -= take;
          if (remaining === sampleRate) {
            consume(weighted / sampleRate);
            remaining = 0;
            weighted = 0;
          }
        }
      }
    },
    result() {
      return { speechSeconds: speechFrames / 100, speechAnalyzedSeconds: analyzedFrames / 100,
        speechDetector: SPEECH_DETECTOR, intervals: intervals.slice() };
    },
    close() {
      if (closed) return;
      closed = true;
      lib.free(pointer);
      lib.fvad_free(handle);
    },
  };
}
