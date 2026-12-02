import { feedbackStorage } from './assistantFeedbackStorage.mjs';
import { feedbackSummary, readFeedbackReply } from './assistantFeedback.mjs';

const root = 'assistant-feedback/v1/';
const manifest = /^assistant-feedback\/v1\/[a-f0-9]{64}\/manifests\/[a-zA-Z0-9_.:-]{1,128}\.json$/;
const replyKey = key => key.replace('/manifests/', '/replies/');
function reject(status, message) {
  throw Object.assign(new Error(message), { status });
}

export async function adminFeedback(event, input, options = {}) {
  // API Gateway sets these fields after authorizing execute-api:Invoke on this exact method.
  const context = event?.requestContext;
  const identity = context?.identity;
  const principal = /^(?:arn:[\w-]+:(?:iam|sts)::)(\d{12}):(?:user\/|assumed-role\/|root$)/.exec(identity?.userArn || '');
  if (event?.resource !== '/admin/assistant-feedback' || event.httpMethod !== 'POST' ||
      !principal || principal[1] !== context.accountId || identity.cognitoIdentityId || context.authorizer?.claims) {
    reject(403, 'admin_required');
  }
  const storage = options.storage || await feedbackStorage();
  const now = options.now || Date.now;
  async function read(key) {
    const object = await storage.read(key);
    if (!object) return null;
    const item = JSON.parse(object.body.toString('utf8'));
    if (item.status !== 'submitted' || !(Date.parse(item.expiresAt) > now())) return null;
    return { item, etag: object.etag };
  }
  if (input?.op === 'list') {
    if (input.cursor != null && (typeof input.cursor !== 'string' || input.cursor.length > 4096)) reject(400, 'invalid_cursor');
    const page = await storage.list(root, input.cursor || undefined, 50);
    const rows = await Promise.all(page.keys.filter(key => manifest.test(key)).map(async key => {
      const record = await read(key);
      return record && { key, ...feedbackSummary(record.item, await readFeedbackReply(storage, replyKey(key))) };
    }));
    return { items: rows.filter(Boolean).sort((a,b) => b.submittedAt.localeCompare(a.submittedAt)), nextCursor: page.nextCursor || null };
  }
  if (input?.op !== 'reply' || typeof input.key !== 'string' || !manifest.test(input.key) ||
      typeof input.text !== 'string' || !input.text.trim() || input.text.length > 2000) reject(400, 'invalid_reply');
  const current = await read(input.key);
  if (!current) reject(410, 'feedback_gone');
  const text = input.text.trim();
  const key = replyKey(input.key);
  const teamReply = { text, createdAt: new Date(now()).toISOString() };
  try {
    // Keep the original submission's object lifecycle unchanged.
    await storage.write(key, Buffer.from(JSON.stringify(teamReply)), 'application/json');
  } catch (error) {
    if (![409,412].includes(error?.$metadata?.httpStatusCode) && !['PreconditionFailed','ConditionalRequestConflict'].includes(error?.name)) throw error;
    if (!await read(input.key)) reject(410, 'feedback_gone');
    const existing = await readFeedbackReply(storage, key);
    if (existing?.text === text) return { teamReply: existing };
    reject(409, 'already_replied');
  }
  // Withdrawal and publishing can race in either order. A tombstone prevents restoring the submission.
  if (!await read(input.key)) {
    await storage.remove(key);
    reject(410, 'feedback_gone');
  }
  return { teamReply };
}
