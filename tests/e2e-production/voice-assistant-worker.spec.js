/** @file 校验生产构建输出的音频 Worker 在实际浏览器加载、运行并返回本轮分析。 */
import { readdir } from 'node:fs/promises';
import { test, expect } from '@playwright/test';

test('生产分析 Worker 在浏览器本机完成录音分析', async ({ page }) => {
  const files = await readdir('dist/assets');
  const worker = files.filter(name => /^voice-assistant-analysis-worker-[\w-]+\.js$/.test(name));
  expect(worker).toHaveLength(1);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  const report = await page.evaluate(async script => {
    const rate = 16000;
    const samples = Float32Array.from({ length: rate / 2 }, (_, n) => 0.2 * Math.sin(2 * Math.PI * n * 190 / rate));
    const thread = new Worker(script, { type: 'module' });
    try {
      return await new Promise((resolve, reject) => {
        thread.onmessage = e => e.data.ok ? resolve(e.data.result) : reject(new Error(e.data.message));
        thread.onerror = e => reject(new Error(e.message));
        thread.postMessage({ samples, sampleRate: rate, materialId: 'a', options: {} });
      });
    } finally { thread.terminate(); }
  }, '/assets/' + worker[0]);
  expect(report.quality.usable).toBe(true);
  expect(report.algorithmVersion).toMatch(/^mandarin-local-/);
  expect(report.syllables).toHaveLength(1);
  expect(report.quality.signalUsable).toBe(true);
  expect(report.syllables[0]).toMatchObject({periodicity:expect.any(Number),rmsDbfs:expect.any(Number),highLowBandDb:expect.any(Number)});
  expect(report.voicedRegions).toHaveLength(1);
  const [[start,end]]=report.voicedRegions;
  expect(end-start).toBeCloseTo(report.summary.voicedSec,3);
  expect(report.summary.medianF0Hz).toBeCloseTo(190, 0);
});
