/** @file 从受保护的练声助手提交登录，分阶段验证等待状态和原地址的恢复。 */
import { Buffer } from 'node:buffer';
import { expect, test } from '@playwright/test';
import { minimalProfileUser } from '../../src/test-utils/fixtures/users/minimal-profile.js';
import { signupAccount } from './helpers/cognito-signup.js';

test.use({ serviceWorkers: 'block' });

/** 构造仅供拦截的本地 Cognito 响应；真实 SDK 仍负责会话通知和用户信息读取。 */
function sessionTokens(clientId) {
  const now = Math.floor(Date.now() / 1000);
  const claims = { sub: minimalProfileUser.userId, iat: now, exp: now + 3600 };
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const token = extra => [encode({ alg: 'RS256', kid: 'fixture' }), encode({ ...claims, ...extra }), 'c2ln'].join('.');
  return {
    AccessToken: token({ token_use: 'access', client_id: clientId, username: signupAccount.username }),
    IdToken: token({ token_use: 'id', aud: clientId, 'cognito:username': signupAccount.username }),
    RefreshToken: 'synthetic-login-return',
    ExpiresIn: 3600,
    TokenType: 'Bearer',
  };
}

test('练声助手登录一次即可返回，等待账号及资料期间不再显示空表单', async ({ page, baseURL }, testInfo) => {
  const origin = new URL(baseURL).origin;
  const target = '/voice-assistant?from=login-test#practice';
  const profilePath = '/user/' + minimalProfileUser.userId;
  const attributes = Promise.withResolvers();
  const profile = Promise.withResolvers();
  let signIns = 0;

  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.hostname.startsWith('cognito-idp.')) {
      const operation = request.headers()['x-amz-target']?.split('.').pop();
      if (operation === 'InitiateAuth') {
        signIns += 1;
        return route.fulfill({ json: { AuthenticationResult: sessionTokens(request.postDataJSON().ClientId) } });
      }
      if (operation === 'GetUser') {
        await attributes.promise;
        return route.fulfill({ json: { Username: signupAccount.username, UserAttributes: [
          { Name: 'sub', Value: minimalProfileUser.userId },
          { Name: 'email', Value: minimalProfileUser.email },
        ] } });
      }
      return route.abort();
    }
    if (decodeURIComponent(url.pathname).endsWith(profilePath)) {
      await profile.promise;
      return route.fulfill({ json: minimalProfileUser });
    }
    if (url.origin === origin) return route.continue();
    return route.abort();
  });

  try {
    await page.goto(target);
    const login = origin + '/login?returnUrl=' + encodeURIComponent(target);
    await expect(page).toHaveURL(login);
    const username = page.getByRole('textbox', { name: '用户名或邮箱' });
    await username.fill(signupAccount.username);
    await page.getByLabel('密码', { exact: true }).fill(signupAccount.password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('status').filter({ hasText: '正在验证身份认证状态' })).toBeVisible();
    await expect(username).toHaveCount(0);

    const readingProfile = page.waitForRequest(request => decodeURIComponent(new URL(request.url()).pathname).endsWith(profilePath));
    attributes.resolve();
    await readingProfile;
    const status = page.getByRole('status').filter({ hasText: '正在读取用户资料' });
    await expect(status).toBeVisible();
    await expect(username).toHaveCount(0);
    await expect(page).toHaveURL(login);
    await testInfo.attach('login-profile-loading', { body: await status.screenshot(), contentType: 'image/png' });

    profile.resolve();
    await expect(page).toHaveURL(origin + target);
    await expect(page.getByRole('heading', { name: '交互式练声助手' })).toBeVisible();
    expect(signIns).toBe(1);
  } finally {
    // 断言失败时也放行挂起的请求，让浏览器上下文正常关闭。
    attributes.resolve();
    profile.resolve();
  }
});
