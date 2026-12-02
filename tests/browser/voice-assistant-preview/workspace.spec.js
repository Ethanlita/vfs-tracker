/** @file 本机合成账号，真实浏览器和正式计划／反馈服务的联合回归。 */
import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';
import { rehearsalWave } from './rehearsal-wave.mjs';

const preview = '/tests/browser/voice-assistant-preview/index.html';
const wave = count => ({ name: 'fixture.wav', mimeType: 'audio/wav', buffer: Buffer.from(rehearsalWave(count)) });

async function fixtureCall(page, profile, op, input = {}) {
  return page.evaluate(async body => {
    const res = await fetch('/__voice_assistant_preview/call', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  }, { profile, op, input });
}

test('完成第一项，刷新并切换示例账户以后从第二项继续', async ({ page }) => {
  await page.goto(preview);
  await page.getByRole('button', { name: '开始或继续今天的练习', exact: true }).click();
  await expect(page.getByRole('heading', { name: '轻哼与元音共鸣' })).toBeVisible();
  const work = page.getByRole('region', { name: '本轮声音任务' });
  await work.getByLabel('导入同一材料的录音').setInputFiles(wave(3));
  await work.getByRole('button', { name: '完成并保存本次事件' }).click();
  const plans = page.getByRole('region', { name: '练习计划' });
  await expect(plans.getByText('本组进度 1 / 2')).toBeVisible();
  await page.reload();
  await expect(plans.getByText('本组进度 1 / 2')).toBeVisible();
  await page.getByLabel('示例账户').selectOption('b');
  await page.getByRole('button', { name: '管理练习计划' }).click();
  await expect(plans.getByText(/还没有练习计划/)).toBeVisible();
  expect((await fixtureCall(page,'b','events.query')).data.events).toEqual([]);
  await page.getByLabel('示例账户').selectOption('a');
  await plans.getByRole('button', { name: '继续今天的练习', exact: true }).click();
  await expect(work.getByRole('heading', { name: '轻松起音' })).toBeVisible();
  await work.getByLabel('导入同一材料的录音').setInputFiles(wave(2));
  await work.getByRole('button', { name: '完成并保存本次事件' }).click();
  await expect(plans.getByText('本组进度 2 / 2')).toBeVisible();
  const history = (await fixtureCall(page,'a','events.query')).data;
  expect(history.events).toHaveLength(2);
  expect(new Set(history.events.map(e => e.link.itemId))).toEqual(new Set(['sample-vowel','sample-onset']));
});

test('完整授权后按原字节提交录音和上下文，另一账户不能读取，撤回后不可再取', async ({ page }) => {
  const cloudPosts = [];
  const local = 'http://127.0.0.1:4175';
  page.on('request', req => { if (req.method() === 'POST' && new URL(req.url()).origin !== local) cloudPosts.push(req.url()); });
  await page.goto(preview);
  await page.getByLabel('给练声助手发消息').fill('帮我看看今天的计划');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.getByRole('log')).toContainText('本机示范回复');
  await page.getByRole('button', { name: '分析一句话', exact: true }).click();
  const file = wave(10);
  const digest = createHash('sha256').update(file.buffer).digest('hex');
  await page.getByLabel('导入同一材料的录音').setInputFiles(file);
  await expect(page.getByRole('button', { name: /^试听第/ })).toHaveCount(10);
  const feedback = page.getByRole('region', { name: '产品反馈' });
  await feedback.getByLabel(/本轮反馈对你有多大帮助/).selectOption('4');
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
  expect(detail.data.context.recordings[0].analysis.syllables).toHaveLength(10);
  const [audio] = detail.data.recordings;
  expect(audio.sha256).toBe(digest);
  const bytes = (await fixtureCall(page,'a','feedback.readChunk',{ feedbackId, recordingId: audio.id, index: 0 })).data.data;
  expect(Buffer.from(bytes,'base64').equals(file.buffer)).toBe(true);
  expect((await fixtureCall(page,'b','feedback.get',{ feedbackId })).status).toBe(404);
  await feedback.getByRole('button', { name: '查看我的反馈' }).click();
  await feedback.getByRole('button', { name: '撤回这条反馈' }).click();
  await feedback.getByRole('button', { name: '确认撤回', exact: true }).click();
  await expect(feedback.getByText('已撤回本次反馈。')).toBeVisible();
  expect((await fixtureCall(page,'a','feedback.readChunk',{ feedbackId, recordingId: audio.id, index: 0 })).status).toBe(410);
  expect(cloudPosts).toEqual([]);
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
  await page.getByRole('button', { name: '管理练习计划' }).click();
  await expect(plans.getByText('我的午间复习', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '本机个人中心' }).click();
  await plans.getByRole('button', { name: /删除.*我的午间复习/ }).click();
  await plans.getByRole('button', { name: '确认删除' }).click();
  await expect(plans.getByText(/还没有练习计划/)).toBeVisible();
  expect((await fixtureCall(page, 'a', 'state.get')).data.plans).toEqual([]);
  expect(outside).toEqual([]);
});
