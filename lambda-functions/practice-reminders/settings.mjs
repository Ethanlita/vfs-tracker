import { runReminderSettings } from './preferences.mjs';
export { runReminderSettings };

function json(statusCode, result) {
  return { statusCode, headers: { 'Cache-Control':'no-store', 'Content-Type':'application/json; charset=utf-8',
    'Access-Control-Allow-Origin':'*', 'Access-Control-Allow-Headers':'Authorization, Content-Type',
    'Access-Control-Allow-Methods':'POST,OPTIONS', 'X-Content-Type-Options':'nosniff' }, body: JSON.stringify(result) };
}

/** The authorizer validates the Cognito token. Identity/recipient fields never come from JSON. */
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
export const handler = event => handleSettings(event);
