/** @file 固定朗读材料的模型输入与时间解码。Charsiu 词表与动态规划参照 charsiu-js，授权见文件末尾。 */

// 只需固定语料中的字。首项来自 Qwen3 词表的单字 token，其余为 Charsiu 的声韵母 ID。
// 逐字编码可保留重复字的独立位置，避免部署完整分词器和多音字模型。
const tokens = {
  他:[42411,146,3], 去:[85336,141,190], 无:[42192,148], 锡:[102813,207,60],
  市:[22697,145,98], 我:[35946,184], 到:[26939,31,26], 黑:[56652,59,37],
  龙:[99465,122,131], 江:[69177,120,75], 把:[99360,28,5], 地:[29490,31,63],
  图:[28029,146,148], 递:[100520,31,63], 给:[89012,58,39], 你:[56568,124,62],
  猫:[100472,123,23], 咪:[103577,123,60], 址:[40623,209,97], 发:[28291,57,3], 吧:[100003,28,7],
};

const timeToken = 151705;

/** 将这一条已知原文转换到两个模型的词表，未知字禁止强行套用其他字序。 */
export function alignmentTargets(syllables, frames) {
  const audioLength = Math.floor(frames / 100) * 13 + Math.ceil(frames % 100 / 8);
  const ids = [151669, ...Array(audioLength).fill(151676), 151670];
  const phones = [];
  for (const [word, {char}] of syllables.entries()) {
    if (!tokens[char]) throw new RangeError('当前材料暂不支持混合字界。');
    const [id, ...phonemes] = tokens[char];
    ids.push(id, timeToken, timeToken);
    for (const phone of phonemes) phones.push({word, char, id:phone});
  }
  return {ids, phones};
}

/** 以输入采样中心为时钟做带限重采样。两条模型轨都用同一份 16 kHz 单声道数据。 */
export function alignmentPcm(samples, rate) {
  if (!Number.isFinite(rate) || rate < 8000 || rate > 192000 ||
      samples.length < rate * 0.1 || samples.length > rate * 30) {
    throw new RangeError('混合字界适用于 0.1 至 30 秒的录音。');
  }
  if (rate === 16000) return samples;
  const step = rate / 16000;
  const output = new Float32Array(Math.round(samples.length / step));
  const cutoff = 0.97 / Math.max(1, step);
  const radius = Math.ceil(16 / cutoff);
  // 相同小数相位复用滤波器。两端镜像，避免补零或丢帧改变时钟。
  const kernels = new Map();
  for (let i = 0; i < output.length; i++) {
    const center = Math.floor(i * step);
    const phase = Math.round((i * step - center) * 10000);
    let kernel = kernels.get(phase);
    if (!kernel) {
      kernel = new Float64Array(radius * 2);
      let total = 0;
      for (let j = 0; j < kernel.length; j++) {
        const delta = j - radius + 1 - phase / 10000;
        const x = Math.PI * cutoff * delta;
        kernel[j] = (x === 0 ? 1 : Math.sin(x) / x) * (0.5 + 0.5 * Math.cos(Math.PI * delta / radius));
        total += kernel[j];
      }
      for (let j = 0; j < kernel.length; j++) kernel[j] /= total;
      kernels.set(phase, kernel);
    }
    let sum = 0;
    for (let j = 0; j < kernel.length; j++) {
      const n = Math.abs(center + j - radius + 1);
      sum += kernel[j] * samples[n < samples.length ? n : 2 * samples.length - 2 - n];
    }
    output[i] = Math.max(-32768, Math.min(32767, Math.round(sum * 32768))) / 32768;
  }
  return output;
}

/** 仅对 Charsiu 副本做 200 ms 局部响度补偿，保留轻读音节，回听与测量始终使用原音。 */
export function charsiuInput(pcm) {
  const radius = 1600;
  const power = new Float64Array(pcm.length + radius * 2);
  for (let i = 0; i < power.length - 1; i++) {
    const n = Math.abs(i - radius);
    power[i+1] = power[i] + pcm[n < pcm.length ? n : 2 * pcm.length - 2 - n] ** 2;
  }
  const balanced = new Float32Array(pcm.length);
  let peak = 0.98;
  for (let i = 0; i < pcm.length; i++) {
    const rms = Math.sqrt((power[i + 2 * radius] - power[i]) / (2 * radius));
    balanced[i] = pcm[i] * Math.min(16, (0.1 / (rms + 1e-8)) ** 0.75);
    peak = Math.max(peak, Math.abs(balanced[i]));
  }
  for (let i = 0; i < balanced.length; i++) {
    balanced[i] = Math.round(balanced[i] * 32768 * 0.98 / peak) / 32768;
  }
  return charsiuNormalize(balanced);
}

/** 按整条均值、方差归一化。 */
function charsiuNormalize(samples) {
  let sum = 0;
  for (const sample of samples) sum += sample;
  const mean = sum / samples.length;
  let power = 0;
  for (const sample of samples) power += (sample - mean) ** 2;
  const variance = power / samples.length;
  if (!Number.isFinite(variance) || variance < 1e-12) throw new Error('录音中缺少有效信号');
  const gain = 1 / Math.sqrt(variance + 1e-7);
  return samples.map(value => (value - mean) * gain);
}

/** 在非静音帧上用单调路径对齐固定声韵母，并把静音间隔留在原时钟上。 */
export function charsiuDecode({dims, data}, targets) {
  const [batch, frames, columns] = dims.length === 2 ? [1, ...dims] : dims;
  if (![2,3].includes(dims.length) || batch !== 1 || ![210,212].includes(columns) || data.length !== frames * columns)
    throw new Error('Charsiu 的输出维度不符');
  const count = targets.length;
  const score = new Float32Array(frames * count);
  const quiet = new Uint8Array(frames);
  for (let frame = 0; frame < frames; frame++) {
    const row = data.subarray(frame * columns, (frame + 1) * columns);
    const max = Math.max(...row);
    const silId = 1;
    quiet[frame] = row[silId] === max;
    let total = 0;
    for (const value of row) total += Math.exp(value - max);
    if (!Number.isFinite(total)) throw new Error('Charsiu 输出包含无效数值');
    for (const [p, target] of targets.entries())
      score[frame * count + p] = Math.exp(row[target.id] - max) / total;
  }

  // 只有连续四帧判为静音时才跳过。
  const speech = [];
  for (let start = 0; start < frames;) {
    let end = start + 1;
    while (end < frames && quiet[start] === quiet[end]) end++;
    if (!quiet[start] || end - start < 4)
      for (let i = start; i < end; i++) speech.push(i);
    start = end;
  }
  if (speech.length < count) throw new Error('Charsiu 检出的语音不足以对齐整句');

  // 每帧停留或前进一个音素，选取后验概率之和最大的路径。
  const best = new Float64Array(count).fill(-Infinity);
  const advance = new Uint8Array(frames * count);
  best[0] = score[speech[0] * count];
  for (let step = 1; step < speech.length; step++) {
    const frame = speech[step];
    for (let p = Math.min(count - 1, step); p >= 0; p--) {
      const i = frame * count + p;
      if (p > 0 && best[p - 1] >= best[p]) {
        best[p] = best[p - 1];
        advance[i] = 1;
      }
      best[p] += score[i];
    }
  }
  const path = new Int16Array(frames).fill(-1);
  let phone = count - 1;
  for (let i = speech.length - 1; i >= 0; i--) {
    const frame = speech[i];
    path[frame] = phone;
    phone -= advance[frame * count + phone];
  }
  if (phone !== 0) throw new Error('Charsiu 音素序列不完整');

  const words = [];
  for (const frame of speech) {
    const {word, char} = targets[path[frame]];
    if (!words[word]) words[word] = [frame / 100, (frame + 1) / 100, char];
    else words[word][1] = (frame + 1) / 100;
  }
  return words;
}

/** Qwen3 使用的 128 个 Slaney 归一化 Mel 滤波器。 */
function melWeights() {
  const step = Math.log(6.4) / 27;
  const maxMel = 15 + Math.log(8) / step;
  const edges = Array.from({ length: 130 }, (_, index) => {
    const mel = index * maxMel / 129;
    return mel < 15 ? mel * 200 / 3 : 1000 * Math.exp((mel - 15) * step);
  });
  return Array.from({ length: 128 }, (_, band) => {
    const [left, mid, right] = edges.slice(band, band + 3);
    const row = [];
    for (let bin = Math.ceil(left / 40); bin * 40 < right; ++bin) {
      const hz = bin * 40;
      const weight = Math.min((hz - left) / (mid - left), (right - hz) / (right - mid));
      row.push([bin, 2 * weight / (right - left)]);
    }
    return row;
  });
}

/** 按 10 ms 步长计算 400 点 Hann 窗对数 Mel 特征。 */
export function qwenFeatures(samples) {
  if (!(samples instanceof Float32Array) || samples.length < 1600 || samples.length > 16_000 * 30) {
    throw new Error('请提供 0.1 至 30 秒的单声道 16 kHz 音频');
  }
  const frames = Math.floor(samples.length / 160);
  const filters = melWeights();
  const features = new Float32Array(128 * frames);
  const power = new Float64Array(201);
  const signal = new Float64Array(400);
  const window = Float64Array.from(signal, (_, i) => .5 - .5 * Math.cos(2 * Math.PI * i / 400));
  // 直接计算 400 点实数 DFT，补零到 512 点会改变频带对应的频率。
  const cos = Float64Array.from({ length: 201 * 400 }, (_, i) =>
    Math.cos(2 * Math.PI * Math.floor(i / 400) * (i % 400) / 400));
  const sin = Float64Array.from(cos, (_, i) =>
    Math.sin(2 * Math.PI * Math.floor(i / 400) * (i % 400) / 400));
  let peak = -Infinity;
  for (let frame = 0; frame < frames; ++frame) {
    for (let i = 0; i < 400; ++i) {
      let pos = Math.abs(frame * 160 + i - 200);
      if (pos >= samples.length) pos = 2 * samples.length - 2 - pos;
      signal[i] = samples[pos] * window[i];
    }
    for (let bin = 0; bin <= 200; ++bin) {
      let real = 0, imag = 0;
      for (let i = 0, at = bin * 400; i < 400; ++i, ++at) {
        real += cos[at] * signal[i];
        imag += sin[at] * signal[i];
      }
      power[bin] = real * real + imag * imag;
    }
    for (let band = 0; band < 128; ++band) {
      let energy = 0;
      for (const [bin, weight] of filters[band]) energy += weight * power[bin];
      const value = Math.log10(Math.max(1e-10, energy));
      features[band * frames + frame] = value;
      peak = Math.max(peak, value);
    }
  }
  for (let i = 0; i < features.length; ++i) features[i] = (Math.max(peak - 8, features[i]) + 4) / 4;
  return { features, frames };
}

/** 只读取时间标记对应的原始格点，倒序和零长度由混合决策按位置排除。 */
export function qwenDecode(logits, ids) {
  const [batch, length, bins] = logits.dims;
  if (batch !== 1 || length !== ids.length || bins !== 5000 || logits.data.length !== length * bins) throw new Error('Qwen 输出形状不符');
  const rawMs = [];
  for (const [index, token] of ids.entries()) {
    if (token !== timeToken) continue;
    const row = logits.data.subarray(index * bins, (index + 1) * bins);
    if (!row.every(Number.isFinite)) throw new Error('Qwen 模型输出数值异常');
    let best = 0;
    for (let bin = 1; bin < bins; ++bin) if (row[bin] > row[best]) best = bin;
    rawMs.push(best * 80);
  }
  return rawMs;
}

/*
MIT License

Copyright (c) 2026 charsiu-js contributors

This project is a JavaScript port of charsiu (https://github.com/lingjzhu/charsiu,
MIT License, Copyright (c) 2021 jzhu). Bundled third-party data and models retain
their own licenses; see ATTRIBUTION.md.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

*/
