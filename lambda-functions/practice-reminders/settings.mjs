/** @file 处理当前登录账户每日练习邮件的设置请求。 */
import { runReminderSettings } from './preferences.mjs';
export { runReminderSettings };

function json(statusCode, result) {
  return { statusCode, headers: { 'Cache-Control':'no-store', 'Content-Type':'application/json; charset=utf-8',
    'Access-Control-Allow-Origin':'*', 'Access-Control-Allow-Headers':'Authorization, Content-Type',
    'Access-Control-Allow-Methods':'POST,OPTIONS', 'X-Content-Type-Options':'nosniff' }, body: JSON.stringify(result) };
}

/**
 * 读取或修改当前账户的提醒设置。账户及邮箱取自 API Gateway 已验证的 Cognito 声明。
 * @param {Object} event API Gateway 代理事件，POST 请求体包含 get 或 set 操作。
 * @param {Object} [options] 可注入设置存储 store、时钟 now、退订令牌生成器 token 及服务状态 available。
 * @returns {Promise<{statusCode: number, headers: Object, body: string}>} HTTP 代理响应。成功时返回设置视图或空的预检结果，失败时 JSON 含 error 代码。
 */
export async function handleSettings(event, options = {}) {
  const method = event.httpMethod || event.requestContext?.http?.method;
  if (method === 'OPTIONS') return json(200, {});
  if (method !== 'POST') return json(405, { error:'method_not_allowed' });
  const claims = event.requestContext?.authorizer?.claims ?? event.requestContext?.authorizer?.jwt?.claims;
  if (!claims?.sub) return json(401, { error:'authentication_required' });
  if (typeof event.body !== 'string' || event.body.length > 8192) return json(400, { error:'invalid_reminder_request' });
  let input;
  try { input = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body,'base64').toString('utf8') : event.body); }
  catch { return json(400, { error:'invalid_reminder_request' }); }
  try { return json(200, await runReminderSettings(claims, input, options)); }
  catch (error) {
    const safe = Number.isInteger(error.status) && /^[a-z_]{1,64}$/.test(error.code ?? '');
    return json(safe ? error.status : 503, { error:safe ? error.code : 'reminder_unavailable' });
  }
}
/**
 * 承接 API Gateway 的练习提醒设置请求，使用生产环境依赖。
 * @param {Object} event 含授权声明、请求方法和设置数据的代理事件。
 * @returns {Promise<{statusCode: number, headers: Object, body: string}>} 带状态码、响应头及 JSON 正文的代理响应。
 */
export const handler = event => handleSettings(event);
