import { test, expect } from '@playwright/test';

test('a comfortable preferred take can advance straight to an unseen sentence', async ({ page }) => {
  const outgoing = [];
  page.on('request', request => {
    if (request.method() === 'POST') outgoing.push(request.url());
  });
  await page.goto('/practice-lab/index.html');
  await page.getByRole('button', { name: '试用合成音示例' }).click();
  const confirm = page.getByRole('button', { name: '确认目标区间' });
  await confirm.nth(0).click();
  await confirm.nth(1).click();
  await expect(page.getByText(/目标字 B 相对 A.*半音/)).toBeVisible();
  await page.getByLabel('哪遍更喜欢？').selectOption('B');
  await page.getByLabel('与想要的声音相比').selectOption('closer');
  await page.getByLabel('这次费力吗？').selectOption('easy');
  await page.getByRole('button', { name: '完成本轮，给我反馈' }).click();
  await expect(page.getByRole('heading', { name:'换一句，试试能否带过去' })).toBeVisible();
  await page.getByRole('button', { name: '开始这项练习' }).click();
  await expect(page.getByText('把地址发给我吧', { exact: true })).toBeVisible();
  expect(outgoing).toEqual([]);
  await page.getByRole('button', { name:'重新开始' }).click();
  await expect(page.getByText('我把地图递给你', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '确认目标区间' })).toHaveCount(0);
});
