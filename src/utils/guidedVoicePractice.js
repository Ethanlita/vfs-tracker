// All pitch targets are relative to the speaker's own comfortable first recording.
export const GUIDED_VERSION = 'guided-practice-1';
const round = n => Math.round(n * 10) / 10;

export function modeOf(exercise) {
  if (!exercise) return '';
  if (exercise.mode) return exercise.mode;
  return ({scale:'scale', closure:'onset', breathing:'breathing', 'scale-up':'scale', 'scale-down':'scale'})[exercise.id] || '';
}

export function intervals(direction) {
  if (direction === 'up') return [0, 2, 4];
  if (direction === 'down') return [0, -2, -4];
  return [0, 2, 4, 2, 0];
}

export function stepPitch(row) {
  const value = row?.analysis?.summary?.medianF0Hz;
  return row?.analysis?.quality?.pitchComparable && Number.isFinite(value) && value > 0 ? value : null;
}

export function pitchTarget(baseHz, semitones) {
  return Number.isFinite(baseHz) && baseHz > 0 ? round(baseHz * 2 ** (semitones / 12)) : null;
}

export function pitchError(hz, target) {
  return Number.isFinite(hz) && hz > 0 && Number.isFinite(target) && target > 0 ? round(12 * Math.log2(hz / target)) : null;
}

// Acoustic envelope proxy, not a physiological measure: 10 ms RMS at 5 ms hops.
// Use the quiet lead-in and the first sustained signal only. A loud lead-in or
// unreliable local amplitude reference yields a missing observation.
export function onsetRiseMs(samples, rate) {
  if (!(samples instanceof Float32Array) || !Number.isFinite(rate) || rate < 8000 || samples.length < .25 * rate) return null;
  const win = Math.round(rate * .01), hop = Math.round(rate * .005), levels = [];
  const end = Math.min(samples.length, Math.round(rate * 3));
  for (let i = 0; i + win <= end; i += hop) {
    let sum = 0, squares = 0;
    for (let j = i; j < i + win; j++) { sum += samples[j]; squares += samples[j] ** 2; }
    levels.push(Math.sqrt(Math.max(0, squares / win - (sum / win) ** 2)));
  }
  const sorted = values => [...values].sort((a,b) => a-b);
  const floor = sorted(levels.slice(0,10))[5];
  const gate = Math.max(.0005, floor * 4);
  const start = levels.findIndex((r,i) => i >= 10 && r >= gate && levels[i+1] >= gate && levels[i+2] >= gate);
  if (start < 0) return null;
  const beginning = levels.slice(start, start + 40);
  if (beginning.length < 16) return null;
  const reference = sorted(beginning)[Math.floor(beginning.length * .9)];
  if (reference < gate * 4 || levels.slice(0,10).some(v => v > reference * .1)) return null;
  const lo = beginning.findIndex(v => v >= reference * .1);
  const hi = beginning.findIndex((v,i) => i >= lo && v >= reference * .9 && beginning[i+1] >= reference * .9);
  return lo < 0 || hi < lo ? null : Math.round((hi-lo) * hop / rate * 1000);
}

export const VIBRATION_LOCATIONS = {
  none:'没有明显振感', lips:'唇边', nose:'鼻周', other:'其他位置',
};

export function selfReportText(report) {
  if (!report) return '';
  const fields = [];
  const location = VIBRATION_LOCATIONS[report.vibrationLocation];
  if (Object.hasOwn(VIBRATION_LOCATIONS,report.vibrationLocation))
    fields.push(report.vibrationLocation === 'none' ? location : '感到振动的位置是'+location);
  const note = typeof report.timbreNote === 'string' ? report.timbreNote.trim().slice(0,100) : '';
  if (note) fields.push('想保留的音色或回听感受「'+note+'」');
  return fields.length ? '本人自述：'+fields.join('，')+'。' : '';
}
