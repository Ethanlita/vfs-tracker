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
  await confirm.nth(0).click();
  await confirm.nth(1).click();
  await expect(lab.getByText(/目标字 B 相对 A.*半音/)).toBeVisible();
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
