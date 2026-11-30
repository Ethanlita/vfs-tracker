/** 产品质控的初始门槛。时间为音频时钟秒数，频率用 Hz，覆盖率为 0–1。 */
const MIN_VOICED_SECONDS = 1;
const MIN_COVERAGE = 0.75;
const QUIET_RMS = 10 ** (-60 / 20);
const LOW_SIGNAL_RMS = 10 ** (-75 / 20);

/** 44.1/48 kHz 用 2048 样点，高采样率使用相近时长的窗口。 */
export function quickF0WindowSize(sampleRate) {
  return 2 ** Math.round(Math.log2(sampleRate * 2048 / 48000));
}

/** 清音和噪声也可能具有信号活动。低音量但有强周期性者仍可以计入有声。 */
export function classifyQuickF0Window(samples, pitch, clarity) {
  let squareSum = 0;
  for (const value of samples) squareSum += value * value;
  const rms = Math.sqrt(squareSum / samples.length);
  const reliable = Number.isFinite(clarity) && clarity > 0.95 && pitch > 50 && pitch < 1000;
  if (rms >= LOW_SIGNAL_RMS && reliable) return { kind: 'voiced', f0: pitch };
  return { kind: rms >= QUIET_RMS ? 'unresolved' : 'quiet', f0: null };
}

/** 以采样时刻累加整段录音，可独立控制图表的刷新率和点数。 */
export function createQuickF0Measurement() {
  let elapsed = 0;
  let voiced = 0;
  let active = 0;
  let missing = 0;
  let weightedHz = 0;
  const intervals = [];
  const chart = [];

  /** 对每个有效时段只计一次，合并同类别的相邻窗口。 */
  function append(end, kind, f0 = null) {
    const start = elapsed;
    const duration = end - start;
    if (duration <= 1e-8) return;
    elapsed = end;
    if (kind === 'missing') missing += duration;
    if (kind === 'voiced' || kind === 'unresolved') active += duration;
    if (kind === 'voiced') {
      voiced += duration;
      weightedHz += f0 * duration;
    }
    const last = intervals[intervals.length - 1];
    if (last?.kind === kind) {
      last.end = end;
      if (f0 !== null) last.hzSeconds += f0 * duration;
    } else {
      intervals.push({ start, end, kind, hzSeconds: f0 === null ? 0 : f0 * duration });
    }
    chart.push({ time: (start + end) / 2, f0 });
    if (chart.length > 200) chart.shift();
  }

  return {
    /** 音频输入中断和结束时的不足一窗保留为未知区间。 */
    addWindow(start, end, { kind, f0 }) {
      if (start > elapsed) append(start, 'missing');
      append(end, kind, f0);
    },
    finish(end) { append(end, 'missing'); },
    chart() { return chart.slice(); },
    /** 即使整段不可汇总，局部有效片段仍可查看。 */
    result() {
      const denominator = active + missing;
      const coverage = denominator > 0 ? Math.min(1, voiced / denominator) : 0;
      const reliable = voiced + 1e-8 >= MIN_VOICED_SECONDS && coverage + 1e-8 >= MIN_COVERAGE;
      return {
        averageF0: reliable ? weightedHz / voiced : null,
        measurement: {
          task: 'quick', material: 'unspecified', algorithmVersion: 'pitchy-4.1.0-v2', statistic: 'mean',
          elapsedSeconds: elapsed, activeSeconds: active, voicedSeconds: voiced, unobservedSeconds: missing,
          coverage, coverageBasis: 'signal-active', reliable,
        },
        intervals: intervals.map(({ start, end, kind, hzSeconds }) => ({
          start, end, kind, f0: kind === 'voiced' ? hzSeconds / (end - start) : null,
        })),
      };
    },
  };
}
