import { test, expect } from '@playwright/test';

/** 在生产 PWA 首次实际断网时启动 Worklet，以合成音轨验证采样及可靠区间。 */
test('离线快测显示可信区间和覆盖率', async ({ page, context }) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const audio = new AudioContext();
      const oscillator = audio.createOscillator();
      oscillator.frequency.value = 220;
      const destination = audio.createMediaStreamDestination();
      oscillator.connect(destination);
      oscillator.start();
      await audio.resume();
      window.quickF0ToneContext = audio;
      return destination.stream;
    };
  });
  await page.goto('/');
  await page.evaluate(() => navigator.serviceWorker.ready);
  if (!await page.evaluate(() => Boolean(navigator.serviceWorker.controller))) {
    await page.reload({ waitUntil: 'domcontentloaded' });
  }
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  const offlineVad = [];
  page.on('response', response => {
    if (/\/libfvad-[^/]+\.wasm(?:\?|$)/.test(response.url())) {
      offlineVad.push(response.ok() && response.fromServiceWorker());
    }
  });
  await context.setOffline(true);
  try {
    await page.goto('/quick-f0-test');
    await page.getByRole('button', { name: '开始测试' }).click();
    await expect(page.getByText('A3', { exact: true })).toBeVisible();
    const start = await page.evaluate(() => window.quickF0ToneContext.currentTime);
    await expect.poll(() => page.evaluate(() => window.quickF0ToneContext.currentTime)).toBeGreaterThan(start + 1.2);
    await page.getByRole('button', { name: '停止测试' }).click();
    await expect(page.getByRole('heading', { name: '测试完成' })).toBeVisible();
    await expect(page.getByText(/估计语音 [\d.]+ 秒/)).toBeVisible();
    await page.getByText('查看估计语音时段').click();
    await expect(page.getByText(/WebRTC 以 10 毫秒为窗/)).toBeVisible();
    expect(offlineVad).toContain(true);
    await page.getByText('查看整段时间及可测片段').click();
    await expect(page.getByText(/可信有声 · 220\.\d Hz/).first()).toBeVisible();
    await expect(page.getByText(/结果仅保留在本页/)).toBeVisible();
    await expect(page.getByRole('button', { name: '保存结果' })).toBeDisabled();
  } finally {
    await context.setOffline(false);
  }
});
