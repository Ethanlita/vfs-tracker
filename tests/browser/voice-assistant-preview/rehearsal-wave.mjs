/** 生成间隔测试音。可将开头指定段数替换为确定性噪声，复现部分有声的录音。 */
export function rehearsalWave(count = 10, { unvoicedCount = 0 } = {}) {
  const rate = 16000, length = Math.round((0.22 * count + 0.12) * rate);
  const samples = new Float32Array(length);
  let noiseState = 17;
  for (let k = 0; k < count; k++) {
    const first = Math.round((0.1 + 0.22 * k) * rate), hz = 155 + 7 * k;
    for (let j = 0; j < 0.16 * rate; j++) {
      const t = j / rate, fade = Math.min(1, t / 0.025, (0.16 - t) / 0.025);
      let value;
      if (k < unvoicedCount) {
        noiseState = (Math.imul(noiseState, 1664525) + 1013904223) >>> 0;
        value = 0.24 * (noiseState / 0x80000000 - 1);
      } else {
        value = 0.2 * Math.sin(2 * Math.PI * hz * t) + 0.04 * Math.sin(4 * Math.PI * hz * t);
      }
      samples[first+j] = fade * value;
    }
  }
  return pcmWave(samples, rate);
}

/** 将合成的单声道浮点信号编码为测试麦克风通用的 PCM16 WAV。 */
export function pcmWave(samples, rate) {
  const length = samples.length;
  const bytes = new Uint8Array(44 + length * 2), view = new DataView(bytes.buffer);
  const word = (offset, str) => { for (let i = 0; i < str.length; i++) bytes[offset + i] = str.charCodeAt(i); };
  word(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); word(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true); word(36, 'data');
  view.setUint32(40, length * 2, true);
  for (let i=0; i<length; i++) view.setInt16(44 + i*2, Math.round(32767*Math.max(-1,Math.min(1,samples[i]))), true);
  return bytes;
}
