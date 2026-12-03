/** 取每一列真实 PCM 的振幅极值。保留短脉冲，并使静音维持在中线上。 */
export function waveformPath(samples, columns = 720) {
  const count = Math.min(columns, samples.length);
  if (!count) return '';
  const top = [], bottom = [];
  let peak = 0.01;
  for (let column = 0; column < count; column++) {
    const start = Math.floor(column * samples.length / count);
    const end = Math.floor((column + 1) * samples.length / count);
    let low = 0, high = 0;
    for (let i = start; i < end; i++) {
      low = Math.min(low, samples[i]);
      high = Math.max(high, samples[i]);
    }
    top.push(high);
    bottom.push(low);
    peak = Math.max(peak, high, -low);
  }
  const point = (i, value) => `${(1000 * i / Math.max(1, count - 1)).toFixed(2)},${(50 - 46 * value / peak).toFixed(2)}`;
  return 'M' + top.map((v, i) => point(i, v)).join(' L') +
    ' L' + bottom.map((v, i) => point(i, v)).reverse().join(' L') + ' Z';
}

/** 搜索当前字两侧最近的已设置端点，让尚未标记的字和字间静音都能保留。 */
export function neighborLimits(bounds, index, duration) {
  let left = 0, right = duration;
  for (let i = index - 1; i >= 0; i--) {
    const edge = bounds[i][1] ?? bounds[i][0];
    if (edge != null) { left = edge; break; }
  }
  for (let i = index + 1; i < bounds.length; i++) {
    const edge = bounds[i][0] ?? bounds[i][1];
    if (edge != null) { right = edge; break; }
  }
  return [left, right];
}

/** 校验单字区间有效且在邻接区间内；零秒是合法的起点。 */
export function validRange([start, end], left, right) {
  return Number.isFinite(start) && Number.isFinite(end) && start >= left && end > start && end <= right;
}

/** 将指针在波形中的位置换算为秒，消除浮点噪声并限制在允许的区间内。 */
export function clampTime(seconds, left, right) {
  return Math.max(left, Math.min(right, Math.round(seconds * 1000) / 1000));
}
