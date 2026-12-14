/** @file 本机合成账号，真实浏览器和正式计划／反馈服务的联合回归。 */
import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getPracticeModelCatalog } from '../../../lambda-functions/gemini-proxy/practiceModels.mjs';
import { connectedReading } from '../../fixtures/connected-reading.mjs';
import { hybridReading } from '../../fixtures/hybrid-reading.mjs';
import { pcmWave } from './rehearsal-wave.mjs';
import { recordTones, recordWave } from '../../e2e/helpers/voice-assistant-audio.js';

const preview = '/tests/browser/voice-assistant-preview/index.html';
// Exercise the full production menu without calling a model provider.
async function useGeminiFixtureCatalog(page) {
  const catalog = getPracticeModelCatalog({ gemini:true });
  await page.route('**/__voice_assistant_preview/call', route => {
    if (route.request().postDataJSON()?.op !== 'catalog') return route.continue();
    return route.fulfill({ json:{ ...catalog, quota:{ limit:24, remaining:24 } } });
  });
}

async function fixtureCall(page, profile, op, input = {}) {
  return page.evaluate(async body => {
    const res = await fetch('/__voice_assistant_preview/call', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  }, { profile, op, input });
}

async function openSkill(page, name) {
  await page.getByRole('region', { name:'练声助手对话' }).waitFor();
  const skill = page.getByRole('button', { name, exact:true });
  if (!(await skill.isVisible())) await page.getByRole('button', { name:'练习功能', exact:true }).click();
  await skill.click();
}

async function sendText(page, content) {
  await page.getByLabel('给练声助手发消息').fill(content);
  await page.getByRole('button', { name:'发送', exact:true }).click();
}

/** 检查按钮实际是否可见，包含仍在布局中、但完全透明的浮层按钮。 */
async function isPainted(locator) {
  return locator.evaluate(element => element.checkVisibility({ opacityProperty:true, visibilityProperty:true }));
}

test('语音测试随助手回复直接出现，刷新与追问都不会伪造对话或开启麦克风', async ({ page }, testInfo) => {
  const question = '看看我的声音怎么样';
  const answer = '先用舒服的音高发一个「啊」，**准备好后开始录音**。';
  const followup = '我现在可以用日常音量吗？';
  const requests = [];
  const operations = [];
  await page.addInitScript(() => {
    const media = navigator.mediaDevices;
    const getUserMedia = media.getUserMedia.bind(media);
    window.testMicrophoneRequests = 0;
    media.getUserMedia = (...args) => {
      window.testMicrophoneRequests++;
      return getUserMedia(...args);
    };
  });
  await page.route('**/__voice_assistant_preview/call', async route => {
    const { op, input } = route.request().postDataJSON();
    operations.push(op);
    if (op !== 'chat') return route.continue();
    requests.push(input);
    const first = input.message === question;
    return route.fulfill({ json: {
      success: true, model: '本机示范回复', reply: first ? answer : '用日常音量就好。',
      actions: first
        ? [{ type:'skill', skill:'interactive_test', label:'交互式嗓音测试' }]
        : [{ type:'skill', skill:'sentence_analysis', label:'分析一句话' }],
    } });
  });
  await page.goto(preview);
  await sendText(page, question);
  const log = page.getByRole('log');
  const users = log.getByRole('article', { name:'你的消息' });
  const replies = log.getByRole('article', { name:'助手回复' });
  const firstReply = replies.filter({ hasText:'先用舒服的音高发一个「啊」' });
  await expect(firstReply.locator('strong').filter({ hasText:'准备好后开始录音' })).toBeVisible();
  const testCard = firstReply.getByRole('region', { name:'本轮声音任务' });
  await expect(testCard.getByRole('heading', { name:'交互式嗓音测试' })).toBeVisible();
  await expect(testCard.getByText('第 1 / 4 项')).toBeVisible();
  await expect(testCard.getByRole('button', { name:'开始录音' })).toBeEnabled();
  const colors = await testCard.evaluate(el => {
    const style = getComputedStyle(el);
    return { border:style.borderTopColor.match(/\d+/g).slice(0,3).map(Number), background:style.backgroundColor };
  });
  expect(Math.min(...colors.border)).toBeGreaterThan(150);
  expect(colors.background).not.toBe('rgba(0, 0, 0, 0)');
  expect(colors.background).not.toBe('rgb(255, 255, 255)');
  await expect(users).toHaveCount(1);
  await expect(replies).toHaveCount(1);
  await expect(users.first()).toContainText(question);
  expect(requests).toHaveLength(1);
  expect(await page.evaluate(() => window.testMicrophoneRequests)).toBe(0);
  await page.locator('.vc-shell').screenshot({ path:testInfo.outputPath('voice-chat-inline-test.png'), animations:'disabled' });

  await page.reload();
  await expect(testCard.getByText('第 1 / 4 项')).toBeVisible();
  expect(requests).toHaveLength(1);
  await sendText(page, followup);
  await expect(replies.filter({ hasText:'用日常音量就好。' })).toHaveCount(1);
  await expect(testCard.getByText('第 1 / 4 项')).toBeVisible();
  await expect(log.getByRole('region', { name:'本轮声音任务' })).toHaveCount(1);
  await expect(users).toHaveCount(2);
  await expect(replies).toHaveCount(2);
  expect(requests).toHaveLength(2);
  expect(requests[1].history.map(({role,content}) => ({role,content}))).toEqual([
    { role:'user', content:question }, { role:'assistant', content:answer },
  ]);
  expect(operations).not.toContain('events.record');
  expect(operations).not.toContain('session.save');
  expect(await page.evaluate(() => window.testMicrophoneRequests)).toBe(0);
});

test('查看工具进度、复制报告、多轮回滚与删除对话', async ({ page, context }, testInfo) => {
  await context.grantPermissions(['clipboard-read','clipboard-write'], { origin:'http://127.0.0.1:4175' });
  const requests = [];
  const compare = '比较这两次示例自测';
  const second = '下一次什么时候测';
  const revised = '换个问题，我要回听哪一段';
  let active, markdown, finishQuery;
  const queryMayFinish = new Promise(resolve => { finishQuery = resolve; });
  await page.route('**/__voice_assistant_preview/call', async route => {
    const { profile, op, input } = route.request().postDataJSON();
    if (op === 'turn.progress' && active && profile === active.profile &&
        input.requestId === active.requestId && input.progressId === active.progressId) {
      return route.fulfill({ json:{ success:true, stages:active.stages } });
    }
    if (op !== 'chat') return route.continue();
    requests.push(input);
    if (input.message !== compare) return route.fulfill({ json:{ success:true, reply:'已收到「'+input.message+'」。', model:'本机示范回复', actions:[] } });
    active = { profile, requestId:input.requestId, progressId:input.progressId, stages:['analyze','query_events'] };
    const query = await fixtureCall(page, profile, 'events.query', { limit:2 });
    try {
      // Release the report only after its lookup progress has reached the browser.
      await queryMayFinish;
      const values = query.data.events.map(event => event.details.metrics.f0MedianHz).sort((a,b) => a - b);
      markdown = ['### 两份测试报告', '', '| 项目 | 报告 A | 报告 B |', '| --- | --- | --- |',
        '| 基频中位数 | '+values[0]+' Hz | '+values[1]+' Hz |'].join('\n');
      return await route.fulfill({ json:{ success:true, reply:markdown, model:'本机示范回复', actions:[],
        toolActivity:[{ name:'query_events' }] } });
    } finally { active = null; }
  });
  await page.goto(preview);
  for (const hz of [215,285]) {
    const saved = await fixtureCall(page,'a','events.record',{ type:'self_test', date:'2026-02-23', requestId:'report-'+hz,
      details:{ materialId:'wuxi',algorithmVersion:'fixture-v1',coverage:0.95,metrics:{ f0MedianHz:hz,coverage:0.95 } } });
    expect(saved.status).toBe(200);
  }
  await expect(page.getByRole('button', { name:'自行选练习',exact:true })).toHaveCount(0);
  const log = page.getByRole('log');
  const replies = log.getByRole('article', { name:'助手回复' });
  try {
    await sendText(page, compare);
    await expect(page.getByRole('status').filter({ hasText:'正在查询你的练习和测试记录' })).toBeVisible();
    await page.getByText('查看处理步骤', { exact:true }).click();
    await page.locator('.vc-shell').screenshot({ path:testInfo.outputPath('voice-chat-tool-progress.png'), animations:'disabled' });
  } finally { finishQuery(); }
  const report = replies.filter({ hasText:'两份测试报告' });
  await expect(report.getByRole('columnheader', { name:'报告 B' })).toBeVisible();
  await expect(report.getByRole('cell', { name:'215 Hz', exact:true })).toBeVisible();
  await expect(report.getByRole('cell', { name:'285 Hz', exact:true })).toBeVisible();
  await expect(page.getByText('查看处理步骤', { exact:true })).toHaveCount(0);
  await expect(report.getByText('本轮处理步骤', { exact:true })).toHaveCount(0);
  for (const name of ['复制这条回复', '反馈这条回复', '回滚上一轮']) {
    const button = report.getByRole('button', { name, exact:true });
    await button.hover();
    await expect(page.getByRole('tooltip', { name, exact:true })).toBeVisible();
    await report.getByRole('heading').hover();
    await expect(page.getByRole('tooltip', { name, exact:true })).toBeHidden();
  }
  const copy = report.getByRole('button', { name:'复制这条回复' });
  await copy.focus();
  await page.keyboard.press('Tab');
  await expect(report.getByRole('button', { name:'反馈这条回复' })).toBeFocused();
  await expect(page.getByRole('tooltip', { name:'反馈这条回复' })).toBeVisible();
  await copy.click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(markdown);
  await page.locator('.vc-shell').screenshot({ path:testInfo.outputPath('voice-chat-markdown-table.png'), animations:'disabled' });
  await sendText(page, second);
  await expect(replies).toHaveCount(2);
  const latest = replies.last();
  await expect(latest.getByRole('button', { name:'回滚上一轮' })).toBeEnabled();
  await latest.getByRole('button', { name:'回滚上一轮' }).click();
  await page.getByRole('dialog', { name:'回滚上一轮' }).getByRole('button', { name:'确认回滚' }).click();
  await expect(page.getByLabel('给练声助手发消息')).toHaveValue(second);
  await expect(log).not.toContainText(second);
  await page.reload();
  await expect(replies).toHaveCount(1);
  await expect(log.getByText('本轮处理步骤', { exact:true })).toHaveCount(0);
  await expect(page.getByLabel('给练声助手发消息')).toHaveValue(second);
  await sendText(page, revised);
  await expect(replies).toHaveCount(2);
  expect(requests.at(-1).history.map(({content}) => content)).toEqual([compare,markdown]);

  const history = page.getByRole('navigation', { name:'历史对话' });
  const open = history.getByRole('button', { name:'打开对话「'+compare+'」' });
  const erase = history.locator('button[aria-label="删除对话「'+compare+'」"]');
  await expect.poll(() => isPainted(erase)).toBe(false);
  await open.hover();
  await expect.poll(() => isPainted(erase)).toBe(true);
  const row = await open.boundingBox(), icon = await erase.boundingBox();
  expect(icon.x).toBeGreaterThan(row.x + row.width / 2);
  expect(icon.x + icon.width).toBeLessThanOrEqual(row.x + row.width);
  expect(icon.y).toBeGreaterThanOrEqual(row.y);
  expect(icon.y + icon.height).toBeLessThanOrEqual(row.y + row.height);
  await history.screenshot({ path:testInfo.outputPath('voice-history-hover.png'), animations:'disabled' });
  await page.getByLabel('给练声助手发消息').hover();
  await expect.poll(() => isPainted(erase)).toBe(false);
  await open.focus();
  await page.keyboard.press('Tab');
  await expect(erase).toBeFocused();
  await expect.poll(() => isPainted(erase)).toBe(true);
  await erase.press('Enter');
  const confirmation = page.getByRole('dialog', { name:'删除对话' });
  await confirmation.getByRole('button', { name:'取消' }).click();
  await expect(replies).toHaveCount(2);
  await open.hover();
  await erase.click();
  await confirmation.getByRole('button', { name:'删除对话',exact:true }).click();
  await expect(page.getByRole('heading', { name:'今天想练什么？' })).toBeVisible();
  await page.reload();
  await expect(history.getByRole('button', { name:'打开对话「'+compare+'」' })).toHaveCount(0);
  await expect(replies).toHaveCount(0);
  expect((await fixtureCall(page,'a','events.query')).data.events).toHaveLength(2);
});

test('推荐按本人实测选卡；助手可为部分有声的整句保留测量并继续推荐', async ({ page }, testInfo) => {
  const requests = [];
  page.on('request', request => {
    if (request.url().endsWith('/__voice_assistant_preview/call') && request.method() === 'POST') {
      const body = request.postDataJSON();
      if (body.op === 'chat') requests.push(body);
    }
  });
  await page.goto(preview);
  const log = page.getByRole('log');
  const work = log.getByRole('region', { name:'本轮声音任务' });
  const day = await page.evaluate(() => new Intl.DateTimeFormat('sv-SE').format(new Date()));
  const seed = await fixtureCall(page, 'a', 'events.record', {
    requestId:'sample-recommendation', type:'self_test', date:day, details:{
      materialId:'wuxi', algorithmVersion:'sample-v1', effort:'easy', coverage:0.94,
      metrics:{ f0MedianHz:200, coverage:0.94, relativeLevelDb:-17 },
    },
  });
  expect(seed.status).toBe(200);
  await openSkill(page, '推荐练习卡');
  const chosen = '同一句，选自己喜欢的听感';
  await expect(work.getByRole('heading', { name:chosen })).toBeVisible();
  await expect(log.getByText('选一项开始练习')).toHaveCount(0);
  await expect(log.getByRole('article', { name:'你的消息' })).toHaveCount(0);
  expect(requests).toHaveLength(1);
  expect(requests[0].input.intent).toBe('exercise_recommendation');
  expect(requests[0].input.observations).toBeUndefined();

  await page.getByLabel('示例账户').selectOption('b');
  await openSkill(page, '推荐练习卡');
  await expect(work.getByRole('heading', { name:'一句话嗓音分析' })).toBeVisible();
  expect(requests).toHaveLength(2);
  expect(requests[1].input.observations).toBeUndefined();
  await page.reload();
  await expect(work.getByRole('heading', { name:'一句话嗓音分析' })).toBeVisible();
  expect(requests).toHaveLength(2);
  await recordTones(page, work, 10, { unvoicedCount:5 });
  await expect(work.getByRole('heading', { name:'本轮实测' })).toBeVisible();
  // 录音和本地测量本身不触发保存。用户点推荐后，由工具处理当前完整练习。
  expect((await fixtureCall(page, 'b', 'events.query')).data.events).toEqual([]);
  expect(requests).toHaveLength(2);
  await work.getByRole('button', { name:'用这次测量推荐' }).click();
  await expect(work.getByRole('heading', { name:chosen })).toBeVisible();
  await expect(work).toHaveCount(1);
  await expect(log.getByRole('article', { name:'你的消息' })).toHaveCount(0);
  expect(requests).toHaveLength(3);
  expect(requests[2].input).toMatchObject({
    intent:'exercise_recommendation', observations:{ materialId:'wuxi', current:{
      detectedMedianF0Hz:expect.any(Number), voicedSec:expect.any(Number),
    } },
  });
  const current = requests[2].input.observations.current;
  expect(current.voicedCoverage).toBeCloseTo(0.5, 1);
  expect(current.medianF0Hz ?? null).toBeNull();
  await expect(log).toContainText('个活动区段可以回听');
  expect(JSON.stringify(requests[2].input)).not.toMatch(/audio\/(?:wav|webm)|data:audio|blob:/);
  const history = (await fixtureCall(page, 'b', 'events.query')).data.events;
  expect(history).toHaveLength(1);
  expect(history[0].details.materialId).toBe('wuxi');
  expect((await fixtureCall(page, 'a', 'events.query')).data.events).toHaveLength(1);
  await page.locator('.vc-shell').screenshot({ path:testInfo.outputPath('voice-chat-recommended-card.png'), animations:'disabled' });
  await page.reload();
  await expect(work.getByRole('heading', { name:chosen })).toBeVisible();
  expect(requests).toHaveLength(3);
  expect((await fixtureCall(page, 'b', 'events.query')).data.events.map(event => event.eventId)).toEqual([history[0].eventId]);
});

test('完成第一项，刷新并切换示例账户以后从第二项继续', async ({ page }) => {
  await page.goto(preview);
  await openSkill(page, '开始或继续今天的练习');
  await expect(page.getByRole('heading', { name: '轻哼与元音共鸣' })).toBeVisible();
  const work = page.getByRole('region', { name: '本轮声音任务' });
  await recordTones(page, work, 3);
  await recordTones(page, work, 3);
  await work.getByRole('button', { name: '发送本轮实测，请模型给建议' }).click();
  const plans = page.getByRole('region', { name: '练习计划' });
  await expect(plans.getByText('本组进度 1 / 2')).toBeVisible();
  await page.reload();
  await expect(plans.getByText('本组进度 1 / 2')).toBeVisible();
  await page.getByLabel('示例账户').selectOption('b');
  await openSkill(page, '管理练习计划');
  await expect(plans.getByText(/还没有练习计划/)).toBeVisible();
  expect((await fixtureCall(page,'b','events.query')).data.events).toEqual([]);
  await page.getByLabel('示例账户').selectOption('a');
  await plans.getByRole('button', { name: '继续今天的练习', exact: true }).click();
  await expect(work.getByRole('heading', { name: '轻松起音' })).toBeVisible();
  await expect(work.getByText(/第一遍：先留半秒安静/)).toBeVisible();
  await recordTones(page, work, 2);
  await work.getByRole('button', { name:'继续下一步' }).click();
  await expect(work.getByText(/第二遍：先留半秒安静/)).toBeVisible();
  await recordTones(page, work, 3);
  await work.getByRole('button', { name: '发送本轮实测，请模型给建议' }).click();
  await expect(plans.getByText('本组进度 2 / 2')).toBeVisible();
  const history = (await fixtureCall(page,'a','events.query')).data;
  expect(history.events).toHaveLength(2);
  expect(new Set(history.events.map(e => e.link.itemId))).toEqual(new Set(['sample-vowel','sample-onset']));
});

test('现场录音缺少候选字界时可以在本机波形上划定、回听和调整', async ({ page }, testInfo) => {
  await page.setViewportSize({ width:390, height:844 });
  await page.goto(preview);
  await openSkill(page, '分析一句话');
  const work = page.getByRole('region', { name:'本轮声音任务' });
  await expect(work.locator('input[type=file]')).toHaveCount(0);
  await recordTones(page, work, 6);
  const player = work.getByLabel('回放本次录音');
  await expect.poll(() => player.evaluate(el => Number.isFinite(el.duration))).toBe(true);
  const duration = await player.evaluate(el => el.duration);
  const overview = work.getByRole('figure', {name:'本次录音的波形与字界'});
  await expect(overview.getByRole('img', {name:'录音振幅'})).toBeVisible();
  await expect(overview.locator('.vc-wave-word')).toHaveCount(0);
  expect(await overview.locator('.vc-wave-voicing i').count()).toBeGreaterThan(0);
  expect(await overview.locator('.vc-wave-guide').count()).toBeGreaterThan(0);
  const metrics = work.getByRole('region', { name:'整段录音的测量' });
  const layout = () => metrics.locator('dl').evaluate(node => ({
    rows:new Set([...node.children].map(cell => cell.offsetTop)).size,
    fits:node.scrollWidth <= node.clientWidth,
  }));
  await expect.poll(layout).toEqual({ rows:2, fits:true });
  await metrics.screenshot({ path:testInfo.outputPath('voice-chat-measurements-narrow.png') });
  await page.setViewportSize({ width:1440, height:900 });
  await expect.poll(layout).toEqual({ rows:1, fits:true });
  await metrics.screenshot({ path:testInfo.outputPath('voice-chat-measurements-wide.png') });
  await page.setViewportSize({ width:390, height:844 });
  await expect(work.getByRole('button', { name:/^试听第/ })).toHaveCount(0);
  await work.getByRole('button', { name:'手动校准字界' }).click();
  const waveform = work.getByRole('group', { name:'录音波形', exact:true });
  const graphic = waveform.getByRole('img', { name:'本次录音的振幅波形' });
  await expect(graphic).toBeVisible();
  expect(await graphic.locator('path[fill]').evaluate(path => path.getBBox().height)).toBeGreaterThan(0);
  const confirm = work.getByRole('button', { name:'确认字界并重新计算' });
  await expect(confirm).toBeDisabled();

  const mark = async (from, to) => {
    await waveform.scrollIntoViewIfNeeded();
    const { x, y, width, height } = await waveform.boundingBox();
    const middle = y + height / 2;
    await page.mouse.move(x + from * width, middle);
    await page.mouse.down();
    await page.mouse.move(x + to * width, middle, { steps:5 });
    await page.mouse.up();
  };
  const boundary = (word, edge) => work.getByRole('slider', { name:`第${word}字${edge}边界` });
  const seconds = async slider => {
    await expect(slider).toBeVisible();
    return Number(await slider.getAttribute('aria-valuenow'));
  };
  await work.getByRole('button', { name:'标记第 1 字 他' }).click();
  await mark(0.10, 0.50);
  const firstStart = await seconds(boundary(1, '开始'));
  const firstEnd = await seconds(boundary(1, '结束'));
  expect(firstStart).toBeCloseTo(duration * 0.10, 1);
  expect(firstEnd).toBeCloseTo(duration * 0.50, 1);
  // 宽拖柄便于触摸；在偏离中心的位置按下时，边界应停在原处，随后只跟随位移。
  const startHandle = boundary(1, '开始');
  await startHandle.click({ position:{ x:4, y:8 } });
  expect(await seconds(startHandle)).toBe(firstStart);
  const handleBox = await startHandle.boundingBox();
  const plotWidth = (await waveform.boundingBox()).width;
  const offset = Math.round(plotWidth * 0.06);
  await page.mouse.move(handleBox.x + 4, handleBox.y + 8);
  await page.mouse.down();
  await page.mouse.move(handleBox.x + 4 + offset, handleBox.y + 8, { steps:5 });
  await page.mouse.up();
  expect(await seconds(startHandle)).toBeCloseTo(firstStart + duration * offset / plotWidth, 2);
  await work.getByRole('button', { name:'回听选区' }).click();
  await expect(work.getByRole('button', { name:'停止回听' })).toBeVisible();
  await expect(work.getByRole('button', { name:'回听选区' })).toBeVisible();

  await work.getByRole('button', { name:'标记第 2 字 去' }).click();
  await mark(0.62, 0.85);
  const secondStart = boundary(2, '开始');
  const before = await seconds(secondStart);
  await secondStart.press('ArrowLeft');
  expect(await seconds(secondStart)).toBeLessThan(before);
  await secondStart.press('Home');
  expect(await seconds(secondStart)).toBeGreaterThanOrEqual(firstEnd);
  await expect(confirm).toBeDisabled();
  await work.getByRole('group', { name:'在波形上校准字界' }).screenshot({
    path:testInfo.outputPath('voice-chat-manual-syllable-waveform.png'), animations:'disabled',
  });
  await work.getByRole('button', { name:'取消', exact:true }).click();
  await expect(waveform).toHaveCount(0);
  await expect(work.getByRole('button', { name:/^试听第/ })).toHaveCount(0);

  // 从完全未标记的录音开始，用键盘选择字、输入区间并完成复算。
  await work.getByRole('button', { name:'手动校准字界' }).press('Enter');
  await work.getByText('精确输入秒数', { exact:true }).press('Enter');
  const chars = [...'他去无锡市我到黑龙江'];
  for (const [i, char] of chars.entries()) {
    const word = i + 1;
    await work.getByRole('button', { name:`标记第 ${word} 字 ${char}` }).press('Enter');
    await work.getByRole('spinbutton', { name:`第${word}字开始秒` }).fill((i * 0.14).toFixed(2));
    await work.getByRole('spinbutton', { name:`第${word}字结束秒` }).fill((i * 0.14 + 0.12).toFixed(2));
  }
  await expect(confirm).toBeEnabled();
  await confirm.press('Enter');
  await expect(work.getByText('已手动标记每个字。')).toBeVisible({ timeout:20000 });
  await expect(work.getByRole('button', { name:/^试听第/ })).toHaveCount(10);
  await expect(overview.locator('.vc-wave-word')).toHaveCount(10);
  await expect(work.getByRole('button',{name:'手动校准字界'})).toHaveCount(0);
  await overview.screenshot({path:testInfo.outputPath('voice-chat-measured-words.png')});
  await work.getByRole('button', { name:'试听第 10 字 江' }).press('Enter');
  await expect(work.getByRole('region', { name:'「江」的测量' }).getByText('1.26–1.38 秒', { exact:true })).toBeVisible();
});

test('模型打开的练习卡反馈包含之后产生的字界状态，手动打开的卡片也可单独反馈', async ({ page }, testInfo) => {
  const privateMessage = '仅用于测试的对话内容，不应出现在卡片反馈中';
  await page.route('**/__voice_assistant_preview/call', route => {
    if (route.request().postDataJSON().op !== 'chat') return route.continue();
    return route.fulfill({ json: { success:true, model:'演示模型', reply:'开始读这句话。',
      actions:[{ type:'skill', skill:'sentence_analysis', label:'分析一句话' }] } });
  });
  await page.goto(preview);
  await sendText(page, privateMessage);
  const reply = page.getByRole('article', { name:'助手回复' }).filter({ hasText:'开始读这句话。' });
  const work = reply.getByRole('region', { name:'本轮声音任务' });
  await recordTones(page, work, 6);
  await expect(work.getByText(/需要 9 处字间分界，本次找到 5 处候选/)).toBeVisible();
  await work.getByRole('button', { name:'手动校准字界' }).click();
  await work.getByRole('button', { name:'标记第 3 字 无' }).click();
  await work.getByRole('button', { name:'反馈这张练习卡' }).click();
  const dialog = page.getByRole('dialog', { name:'反馈这张练习卡' });
  await expect(dialog.getByRole('checkbox', { name:/录音/ })).toHaveCount(0);
  await dialog.getByText('还可以', { exact:true }).click();
  await dialog.getByRole('textbox').fill('自动分字后仍需手动校准');
  await dialog.getByRole('button', { name:'预览提交内容' }).click();
  const confirm = dialog.getByRole('button', { name:'确认提交反馈' });
  await expect(confirm).toBeDisabled();
  await dialog.screenshot({ path:testInfo.outputPath('voice-card-feedback-preview.png'), animations:'disabled' });
  await dialog.getByLabel(/我同意提交上面列出的完整内容/).check();
  await confirm.click();
  await expect(dialog.getByText(/反馈已提交。回执/)).toBeVisible();
  const { items } = (await fixtureCall(page, 'a', 'feedback.list')).data;
  const item = items.find(row => row.text === '自动分字后仍需手动校准');
  expect(item).toBeDefined();
  const { data } = await fixtureCall(page, 'a', 'feedback.get', { feedbackId:item.feedbackId });
  expect(data.context.feedbackTarget).toMatchObject({ kind:'practice-card', anchorId:expect.any(String) });
  expect(data.context.practiceCard).toMatchObject({ title:'一句话嗓音分析', attemptCount:1,
    alignmentStatus:'unavailable', candidateBoundaryCount:5, expectedBoundaryCount:9,
    stage:'boundary-editor', selectedWord:3, markedWords:0 });
  expect(data.recordings).toEqual([]);
  expect(JSON.stringify(data.context)).not.toContain(privateMessage);
  expect(JSON.stringify(data.context)).not.toContain('data:audio');
  await fixtureCall(page, 'a', 'feedback.delete', { feedbackId:item.feedbackId });
  await page.keyboard.press('Escape');

  await work.getByRole('button', { name:'返回对话' }).click();
  await openSkill(page, '分析一句话');
  const newCard = page.getByRole('region', { name:'本轮声音任务' });
  await newCard.getByRole('button', { name:'反馈这张练习卡' }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByText('还可以', { exact:true }).click();
  await dialog.getByRole('button', { name:'预览提交内容' }).click();
  const nextSnapshot = JSON.parse(await dialog.locator('pre').textContent());
  expect(nextSnapshot.practiceCard.attemptCount).toBe(0);
  expect(nextSnapshot.feedbackTarget.itemId).not.toBe(data.context.feedbackTarget.itemId);
  expect(nextSnapshot.practiceCard.alignmentStatus).toBeUndefined();
});

test('完整授权后按原字节提交录音和上下文，另一账户不能读取，撤回后不可再取', async ({ page }, testInfo) => {
  const cloudPosts = [];
  const local = 'http://127.0.0.1:4175';
  page.on('request', req => { if (req.method() === 'POST' && new URL(req.url()).origin !== local) cloudPosts.push(req.url()); });
  await useGeminiFixtureCatalog(page);
  await page.goto(preview);
  await sendText(page, '帮我看看今天的计划');
  const transcript = page.getByRole('log');
  const replies = transcript.getByRole('article', { name:'助手回复' });
  const firstReply = replies.filter({ hasText:'这个示例账户有' }).first();
  await expect(firstReply.getByRole('region', { name:'练习计划' })).toBeVisible();
  // 助手可以展示今天的计划；建立练习会话要等用户选择开始。
  expect((await fixtureCall(page, 'a', 'state.get')).data.session ?? null).toBeNull();
  await page.locator('.vc-shell').screenshot({ path:testInfo.outputPath('voice-chat-desktop.png'), animations:'disabled' });
  await openSkill(page, '分析一句话');
  const work = page.getByRole('region', { name:'本轮声音任务' });
  // The preview allows blob: in media-src only. Hash the Blob handed to the player directly.
  const digestReplay = await page.evaluateHandle(() => {
    const blobs = new Map();
    const create = URL.createObjectURL;
    URL.createObjectURL = function (value) {
      const url = create.call(this, value);
      if (value instanceof Blob) blobs.set(url, value);
      return url;
    };
    return async url => {
      URL.createObjectURL = create;
      const blob = blobs.get(url);
      if (!blob?.size) throw new Error('No recording was attached to the replay player');
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
      return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
    };
  });
  await recordTones(page, work, 10);
  const player = work.getByLabel('回放本次录音');
  await expect.poll(() => player.evaluate(audio => audio.readyState)).toBeGreaterThan(0);
  const digest = await digestReplay.evaluate((hash, url) => hash(url), await player.getAttribute('src'));
  await digestReplay.dispose();
  await expect(page.getByRole('button', { name: /^试听第/ })).toHaveCount(10);
  const response = page.waitForResponse(res=>res.url().endsWith('/__voice_assistant_preview/call') &&
    res.request().method()==='POST' && res.request().postDataJSON().op==='chat');
  await transcript.getByRole('button', { name:'点评我的嗓音' }).click();
  const {reply:measuredReply}=await (await response).json();
  expect(measuredReply).toBeTruthy();
  const measurementReply = replies.filter({ hasText:measuredReply });
  await expect(measurementReply).toBeVisible();
  await expect(transcript.getByText(/已保存本次测试事件/)).toBeVisible();
  await expect(work.getByLabel('回放本次录音')).toBeVisible();
  const laterMessage = '这条消息发生在我想反馈的回复之后';
  await sendText(page, laterMessage);
  await expect(replies.filter({ hasText:'这个示例账户有' })).toHaveCount(2);

  await firstReply.getByRole('button', { name:'反馈这条回复' }).click();
  const dialog = page.getByRole('dialog', { name:'反馈这条回复' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('checkbox', { name:/附上.*录音/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(dialog).not.toBeVisible();

  await measurementReply.getByRole('button', { name:'反馈这条回复' }).click();
  const feedback = dialog.getByRole('region', { name: '产品反馈' });
  await feedback.getByText('还可以', { exact:true }).click();
  await expect(feedback.getByRole('radio', { name:'还可以', exact:true })).toBeChecked();
  await feedback.getByLabel(/哪条建议有用/).fill('我想复查最后一个字的边界');
  await feedback.getByLabel(/附上这轮全部/).check();
  await feedback.getByRole('button', { name: '预览提交内容' }).click();
  expect((await fixtureCall(page, 'a', 'feedback.list')).data.items).toEqual([]);
  const submit = feedback.getByRole('button', { name: '确认提交反馈' });
  await expect(submit).toBeDisabled();
  await feedback.getByLabel(/我同意提交上面列出的完整内容/).check();
  await submit.click();
  await expect(feedback.getByText(/反馈已提交。回执/)).toBeVisible();
  const [{ feedbackId }] = (await fixtureCall(page, 'a', 'feedback.list')).data.items;
  const detail = await fixtureCall(page,'a','feedback.get',{ feedbackId });
  expect(detail.data.text).toBe('我想复查最后一个字的边界');
  expect(detail.data.context.conversation.some(m => m.content === '帮我看看今天的计划')).toBe(true);
  expect(detail.data.context.conversation.some(m => m.content === laterMessage)).toBe(false);
  expect(detail.data.context.conversation.at(-1).content).toBe(measuredReply);
  expect(detail.data.context.feedbackTarget.replyId).toBe(detail.data.context.conversation.at(-1).id);
  expect(detail.data.context.feedbackTarget.threadId).toBeTruthy();
  expect(detail.data.context.recordings[0].analysis.syllables).toHaveLength(10);
  const [audio] = detail.data.recordings;
  expect(audio.sha256).toBe(digest);
  const stored = createHash('sha256');
  for (let index = 0; index < Math.ceil(audio.size / (512 * 1024)); index++) {
    const part = await fixtureCall(page,'a','feedback.readChunk',{ feedbackId, recordingId:audio.id, index });
    expect(part.status).toBe(200);
    stored.update(Buffer.from(part.data.data, 'base64'));
  }
  expect(stored.digest('hex')).toBe(digest);
  expect(detail.data.context.recordings[0].source).toBe('microphone');
  expect((await fixtureCall(page,'b','feedback.get',{ feedbackId })).status).toBe(404);
  await feedback.getByRole('button', { name: '查看我的反馈' }).click();
  await feedback.getByRole('button', { name: '撤回这条反馈' }).click();
  await feedback.getByRole('button', { name: '确认撤回', exact: true }).click();
  await expect(feedback.getByText('已撤回本次反馈。')).toBeVisible();
  expect((await fixtureCall(page,'a','feedback.readChunk',{ feedbackId, recordingId: audio.id, index: 0 })).status).toBe(410);
  expect(cloudPosts).toEqual([]);
});

test('手机端可从历史列表切换对话，刷新后保留消息，键盘可打开额度详情', async ({ page }, testInfo) => {
  await page.setViewportSize({ width:390, height:844 });
  await useGeminiFixtureCatalog(page);
  await page.goto(preview);
  const controls = page.getByRole('group', { name:'模型与额度' });
  const picker = controls.getByRole('button', { name:'模型', exact:true });
  await expect(picker).toHaveText('Hydrogen');
  const send = page.getByRole('button', { name:'发送', exact:true });
  await expect(send).toHaveText('');
  const modelBox = await controls.boundingBox();
  const sendBox = await send.boundingBox();
  const controlGap = sendBox.x - (modelBox.x + modelBox.width);
  expect(controlGap).toBeGreaterThanOrEqual(0);
  expect(controlGap).toBeLessThanOrEqual(18);
  expect(sendBox.width).toBeLessThanOrEqual(44);
  expect(await page.locator('.vc-composer').evaluate(el => getComputedStyle(el).paddingBottom)).toBe('0px');
  expect(await controls.evaluate(el => getComputedStyle(el).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
  await expect(page.getByRole('menu', { name:'选择模型' })).toHaveCount(0);
  await picker.click();
  const menu = page.getByRole('menu', { name:'选择模型' });
  await expect(menu.getByRole('menuitemradio', { name:/Gemini 4 Hydrogen/ })).toHaveText(/4\s*点/);
  await expect(menu.getByRole('menuitemradio', { name:/Claude Haiku/ })).toHaveAttribute('aria-disabled', 'true');
  const bounds = await menu.boundingBox();
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(391);
  await page.locator('.vc-shell').screenshot({ path:testInfo.outputPath('voice-chat-mobile-models.png'), animations:'disabled' });
  await menu.getByRole('menuitemradio', { name:/Gemini 4 Neon/ }).click();
  await expect(picker).toHaveText('Neon');
  await expect(menu).toHaveCount(0);
  const input = page.getByLabel('给练声助手发消息');
  const quota = controls.getByRole('button', { name:/额度详情/ });
  await quota.focus();
  await quota.press('Enter');
  await expect(page.getByRole('tooltip')).toContainText('剩余 24 / 24 点');
  await expect(page.getByRole('tooltip')).toContainText('当前没有待恢复的点数');
  await page.keyboard.press('Escape');

  await input.fill('帮我整理今天的练习');
  await input.press('Shift+Enter');
  await expect(input).toHaveValue('帮我整理今天的练习\n');
  await input.press('Enter');
  const log = page.getByRole('log');
  await expect(log.getByText(/这个示例账户有/, { exact:false })).toBeVisible();
  const userText = await log.getByRole('article', { name:'你的消息' }).locator('.vc-message').boundingBox();
  const assistantText = await log.getByRole('article', { name:'助手回复' }).locator('.vc-message').boundingBox();
  expect(userText.x).toBeGreaterThan(assistantText.x);
  await page.getByRole('button', { name:'新对话', exact:true }).click();
  await expect(page.getByRole('heading', { name:'今天想练什么？' })).toBeVisible();
  await expect(page.getByRole('article', { name:'你的消息' })).toHaveCount(0);
  await sendText(page, '我想换一组练习');
  await expect(log).toContainText('本机示范回复');
  await page.getByRole('button', { name:'对话列表', exact:true }).click();
  const old = page.getByRole('button', { name:/打开对话.*帮我整理今天的练习/ });
  await old.click();
  await expect(log).toContainText('帮我整理今天的练习');
  await expect(log).not.toContainText('我想换一组练习');
  await page.reload();
  await expect(log).toContainText('帮我整理今天的练习');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.locator('.vc-shell').screenshot({ path:testInfo.outputPath('voice-chat-mobile.png'), animations:'disabled' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test.describe('触屏会话删除', () => {
  test.use({ hasTouch:true, viewport:{ width:390, height:844 } });

  test('在列表中直接删除当前会话', async ({ page }) => {
    await page.goto(preview);
    const title = '想练一个元音';
    await sendText(page, title);
    await expect(page.getByRole('article', { name:'助手回复' })).toBeVisible();
    await page.getByRole('button', { name:'对话列表', exact:true }).tap();
    const erase = page.getByRole('button', { name:'删除对话「'+title+'」' });
    await expect.poll(() => isPainted(erase)).toBe(true);
    await erase.tap();
    await expect(page.getByRole('dialog', { name:'删除对话' })).toBeVisible();
  });
});

test('320 像素宽度下模型菜单可完整显示，支持键盘导航和点击外部关闭', async ({ page }) => {
  await page.setViewportSize({ width:320, height:568 });
  await useGeminiFixtureCatalog(page);
  await page.goto(preview);
  const picker = page.getByRole('button', { name:'模型', exact:true });
  await expect(picker).toHaveText('Hydrogen');
  await picker.press('ArrowDown');
  const menu = page.getByRole('menu', { name:'选择模型' });
  await expect(menu).toBeInViewport({ ratio:0.99 });
  const hydrogen = menu.getByRole('menuitemradio', { name:/Gemini 4 Hydrogen/ });
  const neon = menu.getByRole('menuitemradio', { name:/Gemini 4 Neon/ });
  await page.keyboard.press('End');
  await expect(neon).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(hydrogen).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(neon).toBeFocused();
  await page.keyboard.press('Home');
  await expect(hydrogen).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(picker).toBeFocused();
  await picker.click();
  await expect(menu).toBeVisible();
  await page.mouse.click(1, 1);
  await expect(menu).toHaveCount(0);
});

test('个人中心与助手共用练习计划，提醒按示例账户隔离并可关闭', async ({ page }) => {
  const outside = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).origin !== 'http://127.0.0.1:4175') outside.push(request.url());
  });
  await page.goto(preview + '?view=profile');
  await page.getByText('预览提醒邮件', { exact: true }).click();
  await expect(page.getByText('你的每日练习提醒', { exact: true })).toBeVisible();
  await expect(page.getByText(/https:\/\/example\.invalid\/mypage/)).toBeVisible();
  const plans = page.getByRole('region', { name: '练习计划', exact: true });
  await plans.getByRole('button', { name: /编辑.*每日两项短练/ }).click();
  await plans.getByLabel('计划名称').fill('我的午间复习');
  await plans.getByRole('button', { name: '保存计划' }).click();
  await expect(plans.getByText('我的午间复习', { exact: true })).toBeVisible();
  const reminder = page.getByRole('region', { name: '每日练习提醒' });
  await reminder.getByRole('checkbox').check();
  await reminder.getByLabel('提醒时间').fill('12:40');
  await reminder.getByLabel('提醒时区').fill('Asia/Tokyo');
  await reminder.getByRole('button', { name: '保存提醒设置' }).click();
  await expect(reminder.getByText('每日练习提醒已保存。')).toBeVisible();
  await page.reload();
  await expect(reminder.getByRole('checkbox')).toBeChecked();
  await expect(reminder.getByLabel('提醒时间')).toHaveValue('12:40');
  await expect(reminder.getByText(/下次预计发送于/)).toHaveText(/12:40.*Asia\/Tokyo/);

  await page.getByLabel('示例账户').selectOption('b');
  await expect(plans.getByText(/还没有练习计划/)).toBeVisible();
  await expect(reminder.getByRole('checkbox')).not.toBeChecked();
  await page.getByLabel('示例账户').selectOption('a');
  await expect(reminder.getByRole('checkbox')).toBeChecked();
  await reminder.getByRole('checkbox').uncheck();
  await reminder.getByRole('button', { name: '保存提醒设置' }).click();
  await expect(reminder.getByText('每日练习提醒已关闭。')).toBeVisible();

  await page.getByRole('button', { name: '本机练声助手' }).click();
  await openSkill(page, '管理练习计划');
  await expect(plans.getByText('我的午间复习', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '本机个人中心' }).click();
  await plans.getByRole('button', { name: /删除.*我的午间复习/ }).click();
  await plans.getByRole('button', { name: '确认删除' }).click();
  await expect(plans.getByText(/还没有练习计划/)).toBeVisible();
  expect((await fixtureCall(page, 'a', 'state.get')).data.plans).toEqual([]);
  expect(outside).toEqual([]);
});

test('同一遍普通话的四种点评引用实测位置，每个方向都能在原音中核对', async ({page},testInfo) => {
  const inputs=[];
  page.on('request',req=>{
    if(req.url().endsWith('/__voice_assistant_preview/call') && req.method()==='POST') {
      const {op,input}=req.postDataJSON();
      if (op==='chat') inputs.push(input);
    }
  });
  await page.goto(preview+'?demo=first-take');
  const settings=page.getByRole('complementary',{name:'本机试玩设置'});
  const chooser=settings.getByLabel('示例点评方向');
  await expect(settings.getByLabel('示例朗读：我把地图递给你')).toBeVisible();
  const results=settings.getByRole('status');
  for (const [focus, feature] of [['timbre',/共振峰|频带能量/],['rhythm',/多持续/],
    ['voiceQuality',/周期性/],['pitch',/测量位置/]]) {
    await chooser.selectOption(focus);
    await settings.getByRole('button',{name:'查看示例点评'}).click();
    await expect(results).toContainText(feature);
    await expect(results).toContainText(/轻轻延长|轻点一下|轻哼/);
    await expect(results).toContainText(/回听|从这段开头听/);
    await expect(results).not.toContainText(/下一遍|再(?:读|录|测)|试一次|哪一遍/);
    const input=inputs.at(-1);
    expect(input.observations.focus).toBe(focus);
    expect(input.message).toContain('点评我说这句话时的嗓音');
    expect(input.observations.previous).toBeUndefined();
    expect(input.observations.current).toEqual(inputs[0].observations.current);
    if (focus==='timbre') await settings.screenshot({path:testInfo.outputPath('voice-chat-timbre-first-take.png')});
  }
  expect(inputs).toHaveLength(4);
  expect(inputs[0].observations.current.syllables.map(w=>w.char).join('')).toBe('我把地图递给你');
  expect(JSON.stringify(inputs)).not.toMatch(/data:audio|blob:|"samples"/);
});

test('麦克风录音整遍没有基频时仍可按秒数回听并请求节奏点评',async({page})=>{
  await page.goto(preview);
  await openSkill(page,'分析一句话');
  const work=page.getByRole('region',{name:'本轮声音任务'});
  await recordTones(page,work,10,{unvoicedCount:10});
  const regions=work.getByRole('group',{name:'按时间回听活动区段'});
  await expect(regions.getByRole('button').first()).toBeVisible();
  await regions.getByRole('button').first().click();
  await work.getByLabel('这次想听').selectOption('rhythm');
  const pendingReview=page.waitForResponse(res=>res.url().endsWith('/__voice_assistant_preview/call') &&
    res.request().method()==='POST' && res.request().postDataJSON().op==='chat');
  await work.getByRole('button',{name:'点评我的嗓音'}).click();
  const response=await pendingReview;
  expect(response.ok()).toBe(true);
  const {observations}=response.request().postDataJSON().input;
  expect(observations.focus).toBe('rhythm');
  expect(observations.current.replaySegments.length).toBeGreaterThan(1);
  expect(observations.current.syllables).toBeUndefined();
  expect(observations.current.medianF0Hz).toBeUndefined();
  const log=page.getByRole('log');
  expect(response.request().postDataJSON().input.practiceRecord).toBeUndefined();
  const {reply}=await response.json();
  expect(reply).toContain('还无法判断你的轻重或节奏');
  await expect(log.getByRole('article',{name:'助手回复'}).filter({hasText:reply})).toBeVisible();
  await expect(log).toContainText('这次想听节奏与轻重');
});


test('连续元音有频谱转折时逐字回听，并标出最需核对的连读处', async ({page}, testInfo) => {
  const {pcm,rate}=connectedReading('wuxi');
  await page.goto(preview);
  await openSkill(page,'分析一句话');
  const work=page.getByRole('region',{name:'本轮声音任务'});
  await recordWave(page,work,pcmWave(pcm,rate));
  await expect(work.getByRole('button',{name:/^试听第/})).toHaveCount(10);
  await expect(work.getByText(/连读处可优先核对/)).toHaveText(/去｜无.*黑｜龙/);
  await work.getByRole('button',{name:'试听第 9 字 龙'}).click();
  await expect(work.getByRole('region',{name:'「龙」的测量'})).toBeVisible();
  await work.screenshot({path:testInfo.outputPath('voice-chat-connected-speech-syllables.png')});
});

test('一次漏切仍能定位后面的字，连读校准从正确字序开始', async ({page}, testInfo) => {
  const {pcm,rate} = connectedReading('wuxi',{indistinct:true,internalDips:true});
  await page.goto(preview);
  await openSkill(page,'分析一句话');
  const work = page.getByRole('region',{name:'本轮声音任务'});
  await recordWave(page,work,pcmWave(pcm,rate));
  await expect(work.getByRole('button',{name:/^试听第/})).toHaveCount(6);
  await expect(work.getByRole('button',{name:'连读回听 黑龙'})).toBeVisible();
  await expect(work.locator('.vc-wave-word[data-joined="true"]')).toHaveCount(2);
  const enhance = work.getByRole('region',{name:'混合字界'});
  await expect(enhance.getByRole('button',{name:/下载并启用.*1.1 GB/})).toBeEnabled();
  await enhance.getByText('使用已下载的模型').click();
  await enhance.locator('input[type=file]').setInputFiles({
    name:'model_q4.onnx', mimeType:'application/octet-stream', buffer:Buffer.from('invalid'),
  });
  await expect(enhance.getByRole('status')).toContainText('请同时选择');
  await expect(work.getByRole('button',{name:/^试听第/})).toHaveCount(6);
  await work.getByRole('button',{name:'试听第 7 字 到'}).click();
  await expect(work.getByRole('region',{name:'「到」的测量'})).toBeVisible();
  await work.getByRole('button',{name:'连读回听 去无'}).click();
  await expect(work.locator('.vc-word-measurements')).toHaveCount(0);
  await work.screenshot({path:testInfo.outputPath('voice-chat-partial-boundaries.png')});
  await work.getByText('核对整句字界',{exact:true}).click();
  await work.getByRole('button',{name:'编辑整句字界'}).click();
  await expect(work.getByText(/第 2 字「去」/)).toBeVisible();
  await expect(work.getByText(/已标记 6 \/ 10/)).toBeVisible();
});

test('混合字界回听后，反馈预览和提交只带测量结果，不带模型原始时钟', async ({page},testInfo) => {
  const {pcm,rate,models}=hybridReading();
  // 只替换耗时的模型推理，真实 Worker 继续负责切分、复算与消息传递。
  await page.route('https://huggingface.co/**',route=>route.abort());
  await page.route('**/src/audio/voiceAlignmentInference.js*',route=>route.fulfill({
    contentType:'text/javascript',
    body:'export async function alignRecording(){return '+JSON.stringify(models)+'}',
  }));
  await page.goto(preview);
  await openSkill(page,'分析一句话');
  const work=page.getByRole('region',{name:'本轮声音任务'});
  // 让 MediaRecorder 的末帧截断发生在静音内，保留最后一个模型时标。
  const recording=new Float32Array(pcm.length+Math.round(rate*.3));
  recording.set(pcm);
  await recordWave(page,work,pcmWave(recording,rate));
  await work.getByRole('button',{name:/下载并启用/}).click();
  await expect(work.getByText('已用混合字界')).toBeVisible();
  await work.getByRole('button',{name:'试听第 2 字 去'}).click();
  const panel=work.getByRole('region',{name:'去｜无的字界试听'});
  await expect(panel.getByText('双模型估计')).toBeVisible();
  // 让整块波形和确认按钮都进入可视区，避开停靠在对话底部的浮动按钮。
  await panel.evaluate(el=>el.scrollIntoView({block:'center'}));
  await panel.screenshot({path:testInfo.outputPath('voice-chat-hybrid-review.png'),animations:'disabled'});
  await panel.getByRole('button',{name:'确认这处字界'}).click();
  await expect(panel.getByText('已确认字界')).toBeVisible();
  const response=page.waitForResponse(res=>res.url().endsWith('/__voice_assistant_preview/call') &&
    res.request().method()==='POST' && res.request().postDataJSON().op==='chat');
  await work.getByRole('button',{name:'点评我的嗓音'}).click();
  const {reply}=await (await response).json();
  const answer=page.getByRole('article',{name:'助手回复'}).filter({hasText:reply});
  await answer.getByRole('button',{name:'反馈这条回复'}).click();
  const dialog=page.getByRole('dialog',{name:'反馈这条回复'});
  await dialog.getByText('还可以',{exact:true}).click();
  await dialog.getByRole('button',{name:'预览提交内容'}).click();
  await dialog.getByText('查看本次完整上下文').click();
  const previewData=JSON.parse(await dialog.locator('pre').innerText());
  expect(previewData.recordings[0].analysis.alignment.method).toBe('local-hybrid-v1');
  expect(previewData.toolCalls.some(entry=>entry.data?.analysis?.alignment?.hybrid)).toBe(true);
  expect(JSON.stringify(previewData)).not.toMatch(/modelTimes|charsiuWords|qwenMs/);
  await dialog.screenshot({path:testInfo.outputPath('voice-chat-hybrid-feedback.png'),animations:'disabled'});
  await dialog.getByLabel(/我同意提交上面列出的完整内容/).check();
  await dialog.getByRole('button',{name:'确认提交反馈'}).click();
  await expect(dialog.getByText(/反馈已提交。回执/)).toBeVisible();
  const [item]=(await fixtureCall(page,'a','feedback.list')).data.items;
  const {data}=await fixtureCall(page,'a','feedback.get',{feedbackId:item.feedbackId});
  expect(data.context).toEqual(previewData);
  expect(data.recordings).toEqual([]);
  // 生成反馈副本后，同一遍仍能复原原始自动估计。
  await dialog.getByRole('button',{name:'关闭反馈窗口'}).click();
  await panel.getByRole('button',{name:'撤销确认'}).click();
  await expect(panel.getByText('双模型估计')).toBeVisible();
});

test('试听连读候选可以放大、微调、独立确认和撤销', async ({page},testInfo) => {
  const {pcm,rate}=connectedReading('wuxi',{indistinct:true,changingFlank:true});
  await page.goto(preview);
  await openSkill(page,'分析一句话');
  const work=page.getByRole('region',{name:'本轮声音任务'});
  await recordWave(page,work,pcmWave(pcm,rate));
  await work.getByRole('button',{name:'连读回听 黑龙'}).click();
  const panel=work.getByRole('region',{name:'黑｜龙的字界试听'});
  await expect(panel.getByText('建议切点 · 待回听')).toBeVisible();
  const pointer=panel.getByRole('slider',{name:'黑｜龙切点'});
  const start=Number(await pointer.inputValue());
  await panel.getByRole('button',{name:'4×'}).click();
  await pointer.press('ArrowLeft');
  await expect(pointer).toHaveValue(String(start-1));
  await pointer.press('Shift+ArrowRight');
  await expect(pointer).toHaveValue(String(start+9));
  await panel.getByRole('button',{name:'听「黑」'}).click();
  await panel.getByRole('button',{name:'听「龙」'}).click();
  await expect(work.getByRole('button',{name:/^试听第/})).toHaveCount(6);
  await panel.screenshot({path:testInfo.outputPath('joined-syllable-audition.png')});
  await panel.getByRole('button',{name:'确认这处字界'}).click();
  await expect(work.getByRole('button',{name:/^试听第/})).toHaveCount(8);
  await work.getByRole('button',{name:'试听第 9 字 龙'}).click();
  await expect(work.getByRole('region',{name:'「龙」的测量'})).toBeVisible();
  await expect(work.getByRole('button',{name:/发送已核对的「龙」/})).toBeVisible();
  await panel.getByRole('button',{name:'撤销确认'}).click();
  await expect(work.getByRole('button',{name:/^试听第/})).toHaveCount(6);
  await work.getByRole('button',{name:'连读回听 去无'}).click();
  const other=work.getByRole('region',{name:'去｜无的字界试听'});
  await expect(other.getByRole('slider')).toHaveCount(0);
  await other.getByRole('button',{name:'手动放置试听切点'}).click();
  await expect(other.getByRole('slider')).toBeVisible();
});

test('下载的试听页断网后仍能回听、切换参考并读取自己的 WAV', async ({page,context},testInfo) => {
  const file = testInfo.outputPath('voice-boundaries.html');
  execFileSync(process.execPath,[resolve('tests/browser/voice-assistant-preview/build-boundary-trial.mjs'),file]);
  await context.setOffline(true);
  const external = [];
  page.on('request',req => { if (/^https?:/.test(req.url())) external.push(req.url()); });
  await page.goto(pathToFileURL(file).href);
  await expect(page.getByRole('button',{name:'连读回听 黑龙'})).toBeVisible();
  await page.getByRole('button',{name:'示例参考字界'}).click();
  await expect(page.getByRole('button',{name:/^试听第/})).toHaveCount(10);
  const {pcm,rate,spans} = connectedReading('wuxi',{indistinct:true});
  await page.getByLabel('用自己的朗读试听').setInputFiles({name:'合成测试.wav',mimeType:'audio/wav',buffer:Buffer.from(pcmWave(pcm,rate))});
  await expect(page.getByText('合成测试.wav',{exact:true})).toBeVisible();
  await page.getByText('对照已有的逐字时间',{exact:true}).click();
  await page.locator('textarea').fill(spans.map(pair=>pair.join(' ')).join('\n'));
  await page.getByRole('button',{name:'查看我的标注'}).click();
  await expect(page.getByRole('button',{name:'我的标注',exact:true})).toHaveAttribute('aria-pressed','true');
  await page.getByRole('button',{name:'试听第 7 字 到'}).click();
  await expect(page.getByRole('region',{name:'「到」的测量'})).toBeVisible();
  expect(external).toEqual([]);
});
