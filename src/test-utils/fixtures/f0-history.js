import { minimalSelfTest } from './events/self-test/minimal.js';

/** 故意乱序且跨越默认日期范围，覆盖带来源及旧版来源缺失的事件。 */
export const f0HistoryEvents = [
  ['2026-11-15', 220, { f0Measurement: { task: 'spontaneous', material: 'free-speech', algorithmVersion: 'praat-v2.1-filtered-ac', statistic: 'mean' } }],
  ['2026-10-01', 180, { appUsed: 'VFS Tracker Fast F0 Analysis Tool' }],
  ['2026-11-14', 210, { f0Measurement: { task: 'quick', material: 'unspecified', algorithmVersion: 'pitchy-4.1.0-v2', statistic: 'mean' } }],
  ['2026-11-16', 170, { notes: '快速基频测试', jitter: 1.2 }],
].map(([date, fundamentalFrequency, details], index) => ({
  ...minimalSelfTest, eventId: 'f0-history-' + index, date, details: { fundamentalFrequency, ...details },
}));
