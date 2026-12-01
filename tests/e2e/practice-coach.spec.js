import { test, expect } from '@playwright/test';

test('a comfortable preferred take can advance straight to an unseen sentence', async ({ page }) => {
  const outgoing = [];
  page.on('request', request => {
    if (request.method() === 'POST') outgoing.push(request.url());
  });
  await page.goto('/practice-coach');
  const lab = page.frameLocator('iframe[title="普通话练声室"]');
  await lab.getByRole('button', { name: '试用合成音示例' }).click();
  const confirm = lab.getByRole('button', { name: '确认目标区间' });
  for (const i of [0, 1]) {
    await expect(confirm.nth(i)).toBeDisabled();
    await lab.getByRole('button', { name: '回听区间' }).nth(i).click();
    await confirm.nth(i).click();
  }
  await expect(lab.getByText(/合成示例 B 相对 A.*半音/)).toBeVisible();
  await lab.getByLabel('哪遍更喜欢？').selectOption('B');
  await lab.getByLabel('与想要的声音相比').selectOption('closer');
  await lab.getByLabel('这次费力吗？').selectOption('easy');
  await lab.getByRole('button', { name: '完成本轮，给我反馈' }).click();
  await expect(lab.getByRole('heading', { name:'换一句，试试能否带过去' })).toBeVisible();
  await lab.getByRole('button', { name: '开始这项练习' }).click();
  await expect(lab.getByText('把地址发给我吧', { exact: true })).toBeVisible();
  expect(outgoing).toEqual([]);
  await lab.getByRole('button', { name:'重新开始' }).click();
  await expect(lab.getByText('我把地图递给你', { exact: true })).toBeVisible();
  await expect(lab.getByRole('button', { name: '确认目标区间' })).toHaveCount(0);
});

function makeWav(pitch) {
  const rate = 16000;
  const bytes = Buffer.alloc(44 + rate * 2);
  bytes.write('RIFF', 0); bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate * 2, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40);
  for (let i = 0; i < rate; i++) bytes.writeInt16LE(Math.round(6500 * Math.sin(2 * Math.PI * pitch * i / rate)), 44 + 2 * i);
  return { name: 'take.wav', mimeType: 'audio/wav', buffer: bytes };
}

async function completeImportedRound(lab) {
  const slots = lab.locator('.take-card');
  for (const [i, hz] of [[0, 180], [1, 195]]) {
    const slot = slots.nth(i);
    await slot.locator('input[type=file]').setInputFiles(makeWav(hz));
    const confirm = slot.getByRole('button', { name: '确认目标区间' });
    await expect(confirm).toBeDisabled();
    await slot.getByLabel('起点').press('ArrowRight');
    await slot.getByLabel('终点').press('ArrowLeft');
    await slot.getByRole('button', { name: '回听区间' }).click();
    await confirm.click();
    await expect(slot.getByRole('img', { name: /基频曲线/ })).toBeVisible();
  }
  await lab.getByLabel('哪遍更喜欢？').selectOption('B');
  await lab.getByLabel('与想要的声音相比').selectOption('closer');
  await lab.getByLabel('这次费力吗？').selectOption('easy');
  await lab.getByRole('button', { name: '完成本轮，给我反馈' }).click();
}

test('manually selected imports retain their reference and accept only an eligible model choice', async ({ page }) => {
  await page.goto('/practice-coach');
  const lab = page.frameLocator('iframe[title="普通话练声室"]');
  await completeImportedRound(lab);
  await lab.getByText('用自己的 Claude 或 ChatGPT 手动选卡', { exact: true }).click();
  await lab.getByPlaceholder('粘贴返回的 JSON').fill('{"action":"transfer","cardId":"transfer-read"}');
  await lab.getByRole('button', { name: '采用教练选择' }).click();
  await expect(lab.getByText('手动导入选卡', { exact: true })).toBeVisible();
  await lab.getByRole('button', { name: '开始这项练习' }).click();
  await expect(lab.getByRole('button', { name: '播放参照录音' })).toBeVisible();
  await expect(lab.getByText('把地址发给我吧', { exact: true })).toBeVisible();
});

test('online Claude sends one consented summary to the host and names only the responding provider', async ({ page }) => {
  // Isolate model responses. The real iframe, recording workflow and host-message checks still run.
  await page.addInitScript(() => {
    if (window !== window.top) return;
    window.practiceRequests = [];
    window.addEventListener('message', event => {
      if (event.origin !== location.origin || event.source !== document.querySelector('iframe')?.contentWindow) return;
      const { type, requestId, payload } = event.data || {};
      if (type !== 'vfs:coach:hello' && type !== 'vfs:coach:request') return;
      event.stopImmediatePropagation();
      const target = event.source;
      if (type === 'vfs:coach:hello') {
        target.postMessage({ type: 'vfs:coach:ready', requestId, available: true, status: 'local-api',
          providers: ['anthropic'] }, location.origin);
        return;
      }
      window.practiceRequests.push(payload);
      target.postMessage({ type: 'vfs:coach:response', requestId, provider: 'anthropic',
        model: 'claude-test-model', decision: { action: 'transfer', cardId: 'transfer-read' } }, location.origin);
    });
  });
  await page.goto('/practice-coach');
  const lab = page.frameLocator('iframe[title="普通话练声室"]');
  await completeImportedRound(lab);
  expect(await page.evaluate(() => window.practiceRequests)).toEqual([]);
  await lab.getByRole('button', { name: '同意将本轮摘要发给 Claude 选卡' }).click();
  await expect(lab.getByText('Claude 在线选卡 · claude-test-model', { exact: true })).toBeVisible();
  const requests = await page.evaluate(() => window.practiceRequests);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ mode: 'practice_coach', provider: 'anthropic', trigger: 'round-complete' });
  expect(Object.keys(requests[0]).sort()).toEqual(['eligibleChoices', 'mode', 'provider', 'summary', 'trigger']);
  await lab.getByRole('button', { name: '开始这项练习' }).click();
  expect(await page.evaluate(() => window.practiceRequests.length)).toBe(1);
});
