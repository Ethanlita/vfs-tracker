import { test, expect } from '@playwright/test';
import { prepareImportedRound } from './helpers/practice-round.js';

const clipsPermission = '同意仅发送这两个已确认片段给 Gemini';
const observations = {
  measured: '两遍所选片段的音高不同，回听后可以对照自己的偏好。',
  listening: '第二遍的目标字听起来更连贯。请回听 B 的片段核对。',
};

async function openStudio(page) {
  await page.goto('/practice-coach');
  return page.frameLocator('iframe[title="普通话练声室"]');
}

async function mockAuthenticatedHost(page) {
  await page.addInitScript(({ measured, listening }) => {
    if (window !== window.top) return;
    const models = [
      { id: 'claude-haiku', label: 'Claude Haiku 5.5', modelId: 'claude-haiku-5-5',
        provider: 'anthropic', available: true, multiplier: 1 },
      { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', modelId: 'gemini-4-hydrogen',
        provider: 'gemini', available: true, multiplier: 4 },
    ];
    const quota = { limit: 24, remaining: 24, used: 0, nextResetAt: null };
    window.feedbackRequests = [];
    window.addEventListener('message', event => {
      if (event.origin !== location.origin || event.source !== document.querySelector('iframe')?.contentWindow) return;
      const { type, requestId, payload } = event.data || {};
      if (type !== 'vfs:coach:hello' && type !== 'vfs:coach:request') return;
      event.stopImmediatePropagation();
      const reply = message => event.source.postMessage({ requestId, ...message }, location.origin);
      if (type === 'vfs:coach:hello') {
        reply({ type: 'vfs:coach:ready', available: true, status: 'signed-in', models,
          defaultModelId: 'claude-haiku', verifiedAt: '2026-12-01', quota: { ...quota } });
        return;
      }
      const { clips, ...summary } = payload;
      const clipInfo = Object.entries(clips || {}).map(([label, b64]) => {
        const raw = atob(b64);
        const bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
        const header = new DataView(bytes.buffer);
        return { label, signature: raw.slice(0, 4), wave: raw.slice(8, 12),
          seconds: header.getUint32(40, true) / header.getUint32(28, true) };
      });
      window.feedbackRequests.push({ summary, hasClips: Object.hasOwn(payload, 'clips'), clipInfo });
      const row = models.find(model => model.id === summary.modelId && model.provider === summary.provider);
      if (!row || summary.mode !== 'practice_feedback') {
        reply({ type: 'vfs:coach:response', error: 'invalid_coach_request' });
        return;
      }
      quota.used += row.multiplier;
      quota.remaining -= row.multiplier;
      reply({ type: 'vfs:coach:response', provider: row.provider, modelId: row.id, model: row.modelId,
        source: summary.source, feedback: {
          observation: summary.source === 'measured' ? measured : listening,
          tryNext: '放慢一点，用平时的音量再读一次。', check: '回听这两遍并选择更容易复现的版本。',
        }, quota: { ...quota } });
    });
  }, observations);
}

test('a signed-out user can compare the saved Mandarin example without sending an assessment', async ({ page }) => {
  const posted = [];
  page.on('request', request => {
    if (request.method() === 'POST' && /\/gemini-proxy(?:[/?]|$)/.test(request.url())) posted.push(request.url());
  });
  const lab = await openStudio(page);
  await expect(lab.locator('.page-intro').getByText('Pre-Release', { exact: true })).toBeVisible();
  const feedback = lab.getByRole('button', { name: '点评这一遍', exact: true });
  await expect(feedback).toHaveAccessibleDescription('Pre-Release');
  await feedback.click();
  await lab.getByRole('button', { name: '试听普通话示例', exact: true }).click();
  await lab.getByRole('button', { name: '查看已保存的示例点评', exact: true }).click();
  await expect(lab.getByTestId('feedback-source')).toContainText('已保存');
  await expect(lab.getByTestId('feedback-observation')).toHaveText(/\S/);
  expect(posted).toEqual([]);
});

test('measured feedback sends only the summary on explicit confirmation and presents the receipt', async ({ page }) => {
  await mockAuthenticatedHost(page);
  const lab = await openStudio(page);
  await prepareImportedRound(lab);
  await lab.getByRole('button', { name: '点评这一遍', exact: true }).click();
  await expect(lab.getByLabel('点评依据')).toHaveValue('measured');
  expect(await page.evaluate(() => window.feedbackRequests.length)).toBe(0);
  await lab.getByRole('button', { name: /同意发送测量摘要/ }).click();
  await expect(lab.getByTestId('feedback-observation')).toContainText(observations.measured);
  const requests = await page.evaluate(() => window.feedbackRequests);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ hasClips: false, clipInfo: [], summary: {
    mode: 'practice_feedback', source: 'measured', audioConsent: false, provider: 'anthropic',
    modelId: 'claude-haiku', expectedPoints: 1,
  } });
});

test('listening sends only two marked WAV clips to the selected audio model after audio consent', async ({ page }) => {
  await mockAuthenticatedHost(page);
  const lab = await openStudio(page);
  await prepareImportedRound(lab);
  await lab.getByRole('button', { name: '点评这一遍', exact: true }).click();
  await lab.getByLabel('点评依据').selectOption('listening');
  await lab.getByRole('button', { name: '使用 Gemini 4 Hydrogen 听评', exact: true }).click();
  const consent = lab.getByRole('checkbox', { name: clipsPermission });
  const submit = lab.getByRole('button', { name: /同意发送 A\/B 圈定片段/ });
  await expect(consent).not.toBeChecked();
  await expect(submit).toBeDisabled();
  await consent.check();
  await expect(submit).toBeEnabled();
  expect(await page.evaluate(() => window.feedbackRequests.length)).toBe(0);
  await submit.click();
  await expect(lab.getByTestId('feedback-observation')).toContainText(observations.listening);
  const requests = await page.evaluate(() => window.feedbackRequests);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ hasClips: true, summary: {
    source: 'listening', provider: 'gemini', modelId: 'gemini-4-hydrogen', audioConsent: true, expectedPoints: 4,
  } });
  const clips = requests[0].clipInfo;
  expect(clips.map(clip => clip.label).sort()).toEqual(['A', 'B']);
  for (const clip of clips) {
    expect(clip).toMatchObject({ signature: 'RIFF', wave: 'WAVE' });
    // The fixture lasts one second. Each marker moved 10 ms inside an edge.
    expect(clip.seconds).toBeCloseTo(0.98, 2);
  }
});
