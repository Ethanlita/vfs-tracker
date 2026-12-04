/** 在浏览器中验证附件仅随选中的一轮发送，麦克风和供应商 API 均不参与测试。 */
import { expect, test } from '@playwright/test';
import { Buffer } from 'node:buffer';
import { getPracticeModelCatalog } from '../../../lambda-functions/gemini-proxy/practiceModels.mjs';
import { rehearsalWave } from './rehearsal-wave.mjs';

test('原音切换模型后与文档同时发送，刷新及追问不会带出附件', async ({ page, baseURL }) => {
  const endpoint = new URL('/attachments', baseURL).href;
  const text = 'synthetic-private-attachment-body-7351';
  const document = { name: 'private-note-7351.txt', mimeType: 'text/plain', buffer: Buffer.from(text) };
  const wav = { name: 'private-audio-3542.wav', mimeType: 'audio/wav', buffer: Buffer.from(rehearsalWave(3)) };
  const sends = [];
  const plain = [];
  const secretStrings = [document.name, wav.name, text, Buffer.from(text).toString('base64')];
  await page.route('**/__voice_assistant_preview/call', async route => {
    const { op, input } = route.request().postDataJSON();
    if (op === 'catalog') return route.fulfill({ json: {
      ...getPracticeModelCatalog({ gemini: true, anthropic: true }), attachmentEndpoint: endpoint, quota: { limit: 24, remaining: 24 },
    } });
    if (op !== 'chat') return route.continue();
    plain.push(input);
    return route.fulfill({ json: { success: true, reply: '已收到文字追问。', actions: [] } });
  });
  await page.route(endpoint, async route => {
    const req = route.request();
    const form = await new Response(req.postDataBuffer(), { headers: { 'content-type': req.headers()['content-type'] } }).formData();
    const files = form.getAll('file');
    sends.push({ turn: JSON.parse(form.get('turn')), files: await Promise.all(files.map(async file =>
      ({ name: file.name, bytes: Buffer.from(await file.arrayBuffer()) }))) });
    return route.fulfill({ json: { success: true, reply: '已收到本轮材料。', actions: [] } });
  });
  await page.goto('/tests/browser/voice-assistant-preview/index.html');
  const picker = page.getByLabel('选择聊天附件');
  await picker.setInputFiles([document, wav]);
  const switchModel = page.getByRole('button', { name: /切换到 Gemini 4 Hydrogen/ });
  await expect(switchModel).toBeVisible();
  expect(sends).toHaveLength(0);
  await switchModel.click();
  const editor = page.getByLabel('给练声助手发消息');
  const send = page.getByRole('button', { name: '发送', exact: true });
  await editor.fill('请一起看看这两份合成材料。');
  await send.click();
  await expect(page.getByText('已收到本轮材料。', { exact: true }).first()).toBeVisible();
  expect(sends).toHaveLength(1);
  expect(sends[0].turn.modelId).toBe('gemini-4-hydrogen');
  expect(sends[0].files).toEqual([document, wav].map(file => ({ name: file.name, bytes: file.buffer })));
  const store = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  for (const value of secretStrings) {
    expect(JSON.stringify(sends[0].turn)).not.toContain(value);
    expect(store).not.toContain(value);
  }
  await page.reload();
  await editor.fill('现在只发送这一句。');
  await send.click();
  await expect(page.getByText('已收到文字追问。', { exact: true }).first()).toBeVisible();
  expect(sends).toHaveLength(1);
  expect(plain).toHaveLength(1);
  for (const value of secretStrings) expect(JSON.stringify(plain)).not.toContain(value);
});
