import { describe, expect, it } from 'vitest';
import { clampTime, neighborLimits, validRange, waveformPath } from '../../../src/utils/voiceWaveform.js';

describe('逐字波形与区间', () => {
  it('保留 PCM 每列的正负峰和短暂瞬态，静音画在中线', () => {
    const samples = Float32Array.from([0, 0, 0, 0.5, 0, -1, 0, 0]);
    const shape = waveformPath(samples, 4);
    expect(shape).toContain('333.33,27.00');
    expect(shape).toContain('666.67,96.00');
    expect(shape).toContain('0.00,50.00');
    expect(waveformPath(new Float32Array(4), 2)).not.toContain('NaN');
    expect(waveformPath(new Float32Array())).toBe('');
  });

  it('跳过空白区间并限制绘制范围，允许字间停顿和零秒起点', () => {
    const bounds = [[0, 0.8], [null, null], [null, null], [2.3, 3]];
    expect(neighborLimits(bounds, 2, 4)).toEqual([0.8, 2.3]);
    expect(clampTime(-1, 0.8, 2.3)).toBe(0.8);
    expect(clampTime(3, 0.8, 2.3)).toBe(2.3);
    expect(validRange([0, 0.55], 0, 1)).toBe(true);
    expect(validRange([1, 1.8], 0.8, 2.3)).toBe(true);
    expect(validRange([null, 1], 0, 2)).toBe(false);
    expect(validRange([1, 1], 0, 2)).toBe(false);
    expect(validRange([0.79, 1.8], 0.8, 2.3)).toBe(false);
  });
});
