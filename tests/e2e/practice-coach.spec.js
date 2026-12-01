import { test, expect } from '@playwright/test';

test('a comfortable preferred take can advance straight to an unseen sentence', async ({ page }) => {
  const outgoing = [];
  page.on('request', request => {
    if (request.method() === 'POST' && /\/gemini-proxy(?:[/?]|$)/.test(request.url()) &&
        request.postDataJSON()?.mode === 'practice_coach') outgoing.push(request.url());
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

// Product keys and API model identifiers are both present; only the product key goes on the request.
const availableModels = [
  { id: 'claude-haiku', label: 'Claude Haiku 5.5', provider: 'anthropic', modelId: 'claude-haiku-5-5', multiplier: 1, available: true },
  { id: 'gpt-6-luna', label: 'GPT-6 Luna', provider: 'openai', modelId: 'gpt-6-luna', multiplier: 3, available: true },
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', provider: 'gemini', modelId: 'gemini-4-hydrogen', multiplier: 2, available: true },
];
const initialQuota = { limit: 12, used: 2, remaining: 10, nextResetAt: null };

// The message stubs do not replace the iframe, media capture/import workflow or the consent control.
async function openWithCatalog(page, { models = availableModels, quota = initialQuota, failFirst = false, changePrice = false } = {}) {
  await page.addInitScript(({ models, quota, failFirst, changePrice }) => {
    if (window !== window.top) return;
    window.practiceRequests = [];
    window.addEventListener('message', event => {
      if (event.origin !== location.origin || event.source !== document.querySelector('iframe')?.contentWindow) return;
      const { type, requestId, payload } = event.data || {};
      if (type !== 'vfs:coach:hello' && type !== 'vfs:coach:request') return;
      event.stopImmediatePropagation();
      let response;
      if (type === 'vfs:coach:hello') {
        response = { type: 'vfs:coach:ready', requestId, available: true, status: 'signed-in',
          models, defaultModelId: models[0].id, verifiedAt: '2026-12-01', quota };
      } else {
        window.practiceRequests.push(payload);
        const row = models.find(m => m.id === payload.modelId && m.provider === payload.provider && m.available);
        response = { type: 'vfs:coach:response', requestId };
        if (row && changePrice && window.practiceRequests.length === 1) {
          row.multiplier += 1;
          response.error = 'coach_price_changed';
        } else if (!row || (failFirst && window.practiceRequests.length === 1)) {
          response.error = 'provider_unavailable';
        } else {
          Object.assign(response, { provider: row.provider, modelId: row.id, model: row.modelId,
            decision: { action: 'transfer', cardId: 'transfer-read' },
            quota: quota && { ...quota, used: quota.used + row.multiplier, remaining: quota.remaining - row.multiplier } });
        }
      }
      event.source.postMessage(response, location.origin);
    });
  }, { models, quota, failFirst, changePrice });
  await page.goto('/practice-coach');
  const lab = page.frameLocator('iframe[title="普通话练声室"]');
  await completeImportedRound(lab);
  return lab;
}

test('shows the selected model cost before consent; retry reuses its billing request ID', async ({ page }) => {
  const lab = await openWithCatalog(page, { failFirst: true });
  const picker = lab.getByLabel('在线教练模型');
  for (const model of availableModels) {
    await picker.selectOption(model.id);
    await expect(lab.getByText(new RegExp('本轮需 ' + model.multiplier + ' 点'))).toBeVisible();
    await expect(lab.getByText(/剩余 10 \/ 12 点/)).toBeVisible();
  }
  await picker.selectOption('gpt-6-luna');
  const submit = lab.getByRole('button', { name: '同意发送本轮摘要（3 点）' });
  expect(await page.evaluate(() => window.practiceRequests)).toEqual([]);
  await submit.click();
  await expect(lab.getByText(/暂时不可用.*本轮显示本地规则/)).toBeVisible();
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(lab.getByText(/在线选卡.*gpt-6-luna/)).toBeVisible();
  await expect(lab.getByText(/剩余 7 \/ 12 点/)).toBeVisible();
  const requests = await page.evaluate(() => window.practiceRequests);
  expect(requests).toHaveLength(2);
  expect(requests[0]).toMatchObject({ mode: 'practice_coach', provider: 'openai', modelId: 'gpt-6-luna', expectedPoints: 3,
    trigger: 'round-complete' });
  expect(requests[0].requestId).toMatch(/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i);
  expect(requests[1]).toEqual(requests[0]);
  expect(Object.keys(requests[0]).sort()).toEqual(
    ['eligibleChoices', 'expectedPoints', 'mode', 'modelId', 'provider', 'requestId', 'summary', 'trigger']);
  await lab.getByRole('button', { name: '开始这项练习' }).click();
  expect(await page.evaluate(() => window.practiceRequests.length)).toBe(2);
});

test('unconfigured or unverified models cannot run and a known insufficient balance blocks consent', async ({ page }) => {
  const models = [
    { ...availableModels[1], multiplier: 3 },
    { ...availableModels[0], available: false, reason: 'provider_unconfigured' },
    { ...availableModels[2], available: true, verified: false },
  ];
  const lab = await openWithCatalog(page, { models, quota: { ...initialQuota, used: 10, remaining: 2 } });
  const picker = lab.getByLabel('在线教练模型');
  await expect(picker.locator('option[value="claude-haiku"]')).toHaveJSProperty('disabled', true);
  await expect(picker.locator('option[value="gemini-4-hydrogen"]')).toHaveJSProperty('disabled', true);
  await expect(lab.getByText(/剩余 2 \/ 12 点/)).toBeVisible();
  await expect(lab.getByRole('button', { name: '同意发送本轮摘要（3 点）' })).toBeDisabled();
  expect(await page.evaluate(() => window.practiceRequests)).toEqual([]);
});

test('a host without a quota snapshot shows an unknown balance without inventing credits', async ({ page }) => {
  const lab = await openWithCatalog(page, { quota: null });
  await expect(lab.getByText(/剩余额度未知/)).toBeVisible();
  await expect(lab.getByText(/本轮需 1 点/)).toBeVisible();
  expect(await page.evaluate(() => window.practiceRequests)).toEqual([]);
});

test('a price change requires another quote and new explicit consent', async ({ page }) => {
  const lab = await openWithCatalog(page, { changePrice: true });
  const first = lab.getByRole('button', { name: '同意发送本轮摘要（1 点）' });
  await first.click();
  const newQuote = lab.getByRole('button', { name: '同意发送本轮摘要（2 点）' });
  await expect(newQuote).toBeVisible();
  await expect(lab.getByText(/本轮需 2 点/)).toBeVisible();
  expect(await page.evaluate(() => window.practiceRequests.length)).toBe(1);
  await newQuote.click();
  await expect(lab.getByText(/在线选卡.*claude-haiku-5-5/)).toBeVisible();
  const requests = await page.evaluate(() => window.practiceRequests);
  expect(requests.map(row => row.expectedPoints)).toEqual([1, 2]);
  expect(requests[0].requestId).not.toBe(requests[1].requestId);
});
