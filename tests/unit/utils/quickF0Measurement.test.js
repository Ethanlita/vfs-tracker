import { describe, expect, it } from 'vitest';
import { PitchDetector } from 'pitchy';
import { classifyQuickF0Window, createQuickF0Measurement, quickF0WindowSize } from '../../../src/utils/quickF0Measurement.js';

/** 固定种子的四谐波信号，噪声按 RMS 比例设为指定信噪比。 */
function referenceTone(frequency, count, snrDb = Infinity) {
  const signal = new Float32Array(count);
  const noise = new Float32Array(count);
  let state = 73;
  let signalEnergy = 0;
  let noiseEnergy = 0;
  for (let i = 0; i < count; i++) {
    const angle = 2 * Math.PI * frequency * i / 48000;
    signal[i] = Math.sin(angle) + 0.55 * Math.sin(2 * angle) + 0.3 * Math.sin(3 * angle) + 0.15 * Math.sin(4 * angle);
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    noise[i] = state / 2147483648 - 1;
    signalEnergy += signal[i] ** 2;
    noiseEnergy += noise[i] ** 2;
  }
  const scale = Math.sqrt(signalEnergy / noiseEnergy) * 10 ** (-snrDb / 20);
  return signal.map((value, i) => (value + noise[i] * scale) / 3);
}

describe('Audio-clock quick F0', () => {
  it('保留时间缺口和静音，按实际有声时长加权', () => {
    const recorder = createQuickF0Measurement();
    recorder.addWindow(0, 1, { kind: 'quiet', f0: null });
    recorder.addWindow(1, 1.5, { kind: 'voiced', f0: 140 });
    recorder.addWindow(1.5, 3, { kind: 'voiced', f0: 220 });
    recorder.addWindow(1.5, 3, { kind: 'voiced', f0: 220 });
    recorder.finish(3.25);
    const result = recorder.result();
    expect(result.averageF0).toBe(200);
    expect(result.measurement).toMatchObject({ activeSeconds: 2, voicedSeconds: 2, elapsedSeconds: 3.25, unobservedSeconds: .25 });
    expect(result.measurement.coverage).toBeCloseTo(2 / 2.25);
    expect(result.intervals.map(i => i.kind)).toEqual(['quiet', 'voiced', 'missing']);
    expect(recorder.chart().map(p => p.f0)).toEqual([null, 140, 220, null]);
  });

  it('中途无采样与结束尾窗都进入覆盖率分母', () => {
    const recorder = createQuickF0Measurement();
    recorder.addWindow(1, 2, { kind: 'voiced', f0: 180 });
    recorder.finish(3);
    const result = recorder.result();
    expect(result.averageF0).toBeNull();
    expect(result.measurement.coverage).toBeCloseTo(1 / 3);
    expect(result.intervals.map(i => i.kind)).toEqual(['missing', 'voiced', 'missing']);
  });

  it('忽略静音、抑制太短的有效片段，覆盖率仍可见', () => {
    const recorder = createQuickF0Measurement();
    recorder.addWindow(0, 2, classifyQuickF0Window(new Float32Array(128), 220, 1));
    recorder.addWindow(2, 2.1, { kind: 'voiced', f0: 200 });
    expect(recorder.result().measurement.coverage).toBe(1);
    expect(recorder.result().averageF0).toBeNull();
    expect(quickF0WindowSize(48000)).toBe(2048);
    expect(quickF0WindowSize(96000)).toBe(4096);
  });

  it('实际 Pitchy 对干净 140 Hz 接含噪 220 Hz 的选择性缺测不产生整段 140 Hz', () => {
    const size = quickF0WindowSize(48000);
    const detector = PitchDetector.forFloat32Array(size);
    const recorder = createQuickF0Measurement();
    const framesPerTone = 32;
    let start = 0;
    for (const [pitch, snrDb] of [[140, Infinity], [220, 10]]) {
      const wave = referenceTone(pitch, size * framesPerTone, snrDb);
      for (let i = 0; i < wave.length; i += size) {
        const frame = wave.subarray(i, i + size);
        const [frequency, clarity] = detector.findPitch(frame, 48000);
        recorder.addWindow(start / 48000, (start + size) / 48000, classifyQuickF0Window(frame, frequency, clarity));
        start += size;
      }
    }
    const result = recorder.result();
    expect(result.measurement.voicedSeconds).toBeCloseTo(framesPerTone * size / 48000);
    expect(result.measurement.coverage).toBeCloseTo(0.5);
    expect(result.averageF0).toBeNull();
    expect(result.intervals[0].f0).toBeCloseTo(140, 1);
    expect(result.intervals[1].kind).toBe('unresolved');
  });
});
