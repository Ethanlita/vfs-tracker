/** @file 使用真实 Chromium、Web Audio 解码与后台 Worker 验证音节回听、校准流程。 */
import { test, expect } from '@playwright/test';
import { verifyAssistantSyllables } from './helpers/voice-assistant-audio.js';

test('导入带十个音节的 WAV 后可回听、修改字界并在本机复算', async ({ page }) => {
  const submissions = [];
  page.on('request', req => {
    if (req.method() === 'POST') submissions.push(req.url());
  });
  await page.goto('/tests/browser/voice-assistant-audio.html');
  await verifyAssistantSyllables(page);
  expect(submissions).toEqual([]);
});
