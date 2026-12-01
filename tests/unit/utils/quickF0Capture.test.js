import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('快速 F0 音频线程采样', () => {
  it('跨渲染块拼成不重叠的 PCM 窗口，时间间断时不拼接两个不同片段', async () => {
    let Capture;
    const posted = [];
    vi.stubGlobal('AudioWorkletProcessor', class {
      port = { postMessage: data => posted.push(data) };
    });
    vi.stubGlobal('registerProcessor', (name, ctor) => {
      expect(name).toBe('quick-f0-capture');
      Capture = ctor;
    });
    await import('../../../src/audio/quick-f0-worklet.js');
    const processor = new Capture({ processorOptions: { windowSize: 4 } });
    function process(start, values) {
      vi.stubGlobal('currentFrame', start);
      return processor.process(values ? [[Float32Array.from(values)]] : [[]]);
    }
    process(100, [1, 2, 3]);
    process(103, [4, 5, 6]); // 正好完成第一窗，留下两点。
    process(106, null);      // 两点残窗缺失，不能与后段合并。
    process(112, [7, 8, 9, 10, 11, 12, 13, 14, 15]);
    process(130, [16, 17, 18, 19]); // 不经空输入也能发现时钟跳跃。
    expect(posted.map(({ startFrame, samples }) => [startFrame, [...samples]])).toEqual([
      [100, [1, 2, 3, 4]],
      [112, [7, 8, 9, 10]],
      [116, [11, 12, 13, 14]],
      [130, [16, 17, 18, 19]],
    ]);
  });
});
