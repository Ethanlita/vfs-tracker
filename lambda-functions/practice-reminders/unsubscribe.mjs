/** @file 处理邮件中的每日练习提醒退订链接和一键退订请求。 */
import { unsubscribe } from './preferences.mjs';

const headers = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
};

function page(statusCode, content) {
  return { statusCode, headers, body: '<!doctype html><html lang="zh-CN"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>VFS Tracker 练习提醒</title>' +
    '<main><h1>VFS Tracker 练习提醒</h1>' + content + '</main></html>' };
}

async function confirmed(event) {
  if (typeof event.body !== 'string' || event.body.length > 16000) return false;
  const type = Object.entries(event.headers ?? {}).find(([k]) => k.toLowerCase() === 'content-type')?.[1] || '';
  if (!/^(?:application\/x-www-form-urlencoded|multipart\/form-data)(?:\s*;|$)/i.test(type)) return false;
  try {
    const body = Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf8');
    const data = await new Response(body, { headers:{'Content-Type':type} }).formData();
    return data.get('confirm') === '1' || data.get('List-Unsubscribe') === 'One-Click';
  } catch { return false; }
}

/**
 * GET 显示确认表单，HEAD 返回空正文，经确认的 POST 才尝试关闭该订阅。
 * @param {Object} event API Gateway 代理事件，查询参数 u 和 t 对应账户及退订令牌。
 * @param {Object} [options] 可注入订阅存储 store 和时钟 now。
 * @returns {Promise<{statusCode: number, headers: Object, body: string}>} HTML 代理响应。已关闭或已失效的订阅共用确认页。
 */
export async function handleUnsubscribe(event, options = {}) {
  const method = event.httpMethod || event.requestContext?.http?.method;
  if (method === 'HEAD') return { statusCode:200, headers, body:'' };
  if (method === 'GET') return page(200,
    '<p>确认后，每日练习提醒将停止发送。你可以在个人中心重新开启。</p>' +
    '<form method="post"><button type="submit" name="confirm" value="1">关闭每日练习提醒</button></form>');
  if (method !== 'POST') return page(405, '<p>请求方式不支持。</p>');
  if (!await confirmed(event)) return page(400, '<p>请打开邮件中的退订链接并点击确认。</p>');
  const { u, t } = event.queryStringParameters ?? {};
  try {
    await unsubscribe(u, t, options);
    return page(200, '<p>此链接对应的订阅已关闭或已失效。如需查看当前设置，请打开个人中心。</p>');
  } catch (error) {
    if (error?.code === 'invalid_unsubscribe_link') return page(400, '<p>退订链接格式不完整。请从原邮件重新打开，或在个人中心关闭提醒。</p>');
    return page(503, '<p>本次退订未能确认。请稍后重试，或在个人中心关闭提醒。</p>');
  }
}
/**
 * 处理来自浏览器或邮件客户端的退订请求，使用生产环境依赖。
 * @param {Object} event 包含请求方法、查询参数及可选确认表单的代理事件。
 * @returns {Promise<{statusCode: number, headers: Object, body: string}>} 带状态码、响应头及页面正文的代理响应，HEAD 的正文为空。
 */
export const handler = event => handleUnsubscribe(event);
