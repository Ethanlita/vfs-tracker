/** @file 使用真实生产路由、合成 Cognito 会话及私有事件响应验证两张个人基频图。 */
import { expect, test } from '@playwright/test';
import { loadEnv } from 'vite';
import process from 'node:process';
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { f0HistoryEvents } from '../../src/test-utils/fixtures/f0-history.js';
import { minimalProfileUser } from '../../src/test-utils/fixtures/users/minimal-profile.js';

// 此用例需要拦截所有 API 请求，PWA 离线安装和资源缓存由同目录的其他流程验证。
test.use({ serviceWorkers: 'block' });

/** 沿用生产构建的公开客户端 ID。测试生成自有会话，所有 Cognito 和私有 REST 请求仅返回 fixture。 */
async function prepareHistory(page, baseURL) {
  // npm run build 先加载 .env.local/.env.contract，再交给 Vite 解析 production 环境。
  const key = 'VITE_COGNITO_USER_POOL_WEB_CLIENT_ID';
  const readClient = file => existsSync(file) ? parseEnv(readFileSync(file, 'utf8'))[key] : undefined;
  const clientId = process.env[key] || readClient('.env.local') || readClient('.env.contract') || loadEnv('production', process.cwd(), key)[key];
  if (!clientId) throw new Error('缺少生产测试构建使用的 Cognito 客户端 ID');
  const { userId, email } = minimalProfileUser;
  const origin = new URL(baseURL).origin;
  const testDate = new Date('2026-11-20T12:00:00Z');
  await page.clock.setFixedTime(testDate);
  await page.addInitScript(({ clientId, userId, origin, now }) => {
    if (location.origin !== origin) return;
    const username = 'synthetic-history-user';
    const encode = object => btoa(JSON.stringify(object)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
    const jwt = claims => [
      encode({ alg: 'RS256', kid: 'e2e' }),
      encode({ sub: userId, 'cognito:username': username, iat: now, exp: now + 3600, ...claims }),
      'c2ln',
    ].join('.');
    const prefix = `CognitoIdentityServiceProvider.${clientId}`;
    const key = `${prefix}.${username}`;
    localStorage.setItem(`${prefix}.LastAuthUser`, username);
    localStorage.setItem(`${key}.idToken`, jwt({ token_use: 'id', aud: clientId }));
    localStorage.setItem(`${key}.accessToken`, jwt({ token_use: 'access', client_id: clientId, username }));
    localStorage.setItem(`${key}.refreshToken`, 'synthetic-refresh-token');
    localStorage.setItem(`${key}.clockDrift`, '0');
  }, { clientId, userId, origin, now: Math.floor(testDate.getTime() / 1000) });

  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const pathname = decodeURIComponent(url.pathname);
    if (request.method() === 'OPTIONS') {
      return route.fulfill({ status: 204, headers: {
        'access-control-allow-origin': origin, 'access-control-allow-methods': 'GET,POST,OPTIONS',
        'access-control-allow-headers': request.headers()['access-control-request-headers'] || '*',
      } });
    }
    const headers = { 'access-control-allow-origin': origin };
    if (url.hostname.startsWith('cognito-idp.')) {
      const action = request.headers()['x-amz-target']?.split('.').pop();
      if (action !== 'GetUser') return route.abort();
      return route.fulfill({ contentType: 'application/x-amz-json-1.1', headers, body: JSON.stringify({
        Username: 'synthetic-history-user', UserAttributes: [
          { Name: 'sub', Value: userId }, { Name: 'email', Value: email }, { Name: 'email_verified', Value: 'true' },
        ],
      }) });
    }
    if (request.method() === 'GET' && pathname.endsWith('/events/' + userId)) {
      return route.fulfill({ headers, json: { complete: true, events: f0HistoryEvents } });
    }
    if (request.method() === 'GET' && pathname.endsWith('/user/' + userId)) {
      return route.fulfill({ headers, json: minimalProfileUser });
    }
    if (url.origin === origin) return route.continue();
    return route.abort();
  });
}

test('个人声音频率分析的时间范围、组合筛选、空态及清除', async ({ page, baseURL }, testInfo) => {
  await prepareHistory(page, baseURL);
  await page.goto('/mypage');
  const filters = page.getByRole('group', { name: '基频记录筛选' });
  const latest = page.getByText('最新值', { exact: true }).locator('../..');
  const average = page.getByText('平均值', { exact: true }).locator('../..');
  await expect(filters).toBeVisible();
  await expect(latest).toContainText('170Hz');
  await expect(average).toContainText('200.00Hz');
  await filters.getByRole('combobox', { name: '任务' }).selectOption('quick');
  await expect(average).toContainText('210.00Hz');
  await page.getByRole('button', { name: '全部', exact: true }).click();
  await expect(average).toContainText('195.00Hz');
  await filters.getByRole('combobox', { name: '算法版本' }).selectOption('unknown');
  await expect(latest).toContainText('180Hz');
  await filters.getByRole('combobox', { name: '材料' }).selectOption('free-speech');
  await expect(page.getByText('当前时间范围内没有符合筛选的基频记录')).toBeVisible();
  await testInfo.attach('f0-history-filters', { body: await filters.screenshot(), contentType: 'image/png' });
  await filters.getByRole('button', { name: '清除基频筛选' }).click();
  await expect(average).toContainText('195.00Hz');
  await expect(latest).toContainText('170Hz');
});

test('登录首页的历史曲线支持独立筛选和清除，最近活动仍可见', async ({ page, baseURL }) => {
  await prepareHistory(page, baseURL);
  await page.goto('/');
  const filters = page.getByRole('group', { name: '基频记录筛选' });
  const chart = page.locator('.dashboard-card').filter({ has: page.getByRole('heading', { name: /声音频率图表/ }) });
  await expect(chart.locator('canvas')).toBeVisible();
  await filters.getByRole('combobox', { name: '任务' }).selectOption('quick');
  await filters.getByRole('combobox', { name: '算法版本' }).selectOption('praat-v2.1-filtered-ac');
  await expect(chart.getByText('没有符合当前筛选的基频记录')).toBeVisible();
  await expect(page.getByText('进行了自我测试').first()).toBeVisible();
  await filters.getByRole('button', { name: '清除基频筛选' }).click();
  await expect(chart.locator('canvas')).toBeVisible();
  await expect(filters.getByRole('combobox', { name: '任务' })).toHaveValue('');
});
