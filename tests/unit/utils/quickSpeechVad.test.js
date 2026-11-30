import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import process from 'node:process';
import { expect, it } from 'vitest';
import { createQuickSpeechVad } from '../../../src/audio/quickSpeechVad.js';
import { classifyQuickF0Window } from '../../../src/utils/quickF0Measurement.js';

/** 用产品实际的二进制和采样时钟验证各类信号，无需 mock 语音判别。 */
async function createDetector(rate) {
  const bytes = await readFile(resolve(process.cwd(), 'src/audio/libfvad.wasm'));
  const { instance } = await WebAssembly.instantiate(bytes);
  return createQuickSpeechVad(instance.exports, rate, 0);
}

it('数字静音、平稳背景噪声、元音及无周期摩擦音具有不同的语音/F0结果', async () => {
  const rate = 48000;
  const vad = await createDetector(rate);
  let cursor = 0;
  let state = 23;
  function noise() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2147483648 - 1;
  }
  function add(duration, sample) {
    const data = Float32Array.from({ length: Math.round(duration * rate) }, (_, i) => sample(i / rate));
    for (let i = 0; i < data.length; i += 2048) vad.addWindow(cursor + i, data.subarray(i, i + 2048));
    cursor += data.length;
    return data;
  }
  try {
    add(.6, () => 0);
    expect(vad.result().speechSeconds).toBe(0);
    const background = add(2, () => .005 * noise());
    const baseline = vad.result().speechSeconds;
    expect(baseline).toBeLessThan(.5);
    expect(classifyQuickF0Window(background, 0, 0).kind).toBe('unresolved');

    add(.8, t => {
      const phase = 2 * Math.PI * (150 * t + 3 * t * t);
      const amp = .16 * (.72 + .28 * Math.sin(2 * Math.PI * 4 * t));
      return amp * (Math.sin(phase) + .5 * Math.sin(2 * phase) + .7 * Math.sin(4 * phase) + .3 * Math.sin(9 * phase));
    });
    const afterVowel = vad.result().speechSeconds;
    expect(afterVowel - baseline).toBeGreaterThan(.1);
    let previous = 0;
    const fricative = add(.1, () => {
      const value = noise();
      const highPassed = .12 * (value - previous);
      previous = value;
      return highPassed;
    });
    expect(classifyQuickF0Window(fricative, 0, 0).f0).toBeNull();
    // 清辅音样转接可能受 VAD 时间连续性影响，但估计语音时长独立于 Pitchy 和有声时长。
    expect(vad.result().speechSeconds).toBeGreaterThan(afterVowel);
    expect(vad.result().speechAnalyzedSeconds).toBeCloseTo(3.5);
    expect(vad.result().intervals.length).toBeGreaterThan(0);
  } finally { vad.close(); }
});

it('44.1kHz 非整除采样率保持 10ms 时间；间断前的不足一窗不拼入下一段', async () => {
  const vad = await createDetector(44100);
  try {
    vad.addWindow(0, new Float32Array(440));
    vad.addWindow(44100, new Float32Array(44137));
    expect(vad.result().speechAnalyzedSeconds).toBe(1);
    expect(vad.result().speechSeconds).toBe(0);
  } finally { vad.close(); }
});
