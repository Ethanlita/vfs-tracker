/** @file 按账户的本地日期领取到期提醒并通过 SES 投递。 */
import { randomUUID } from 'node:crypto';
import { deliveryConfigured, isMailbox, nextReminderAt, occurrenceDay } from './schedule.mjs';

const MINUTE = 60_000;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const html = text => text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const conditional = error => error?.name === 'ConditionalCheckFailedException';
const throttled = e => e?.$metadata?.httpStatusCode === 429 || ['TooManyRequestsException', 'ThrottlingException'].includes(e?.name);

export function messageFor(row, email, env) {
  if (!isMailbox(email) || !/^[A-Za-z0-9_-]{43}$/.test(row.unsubscribeToken || '')) throw new Error('invalid_reminder_destination');
  const leave = new URL(env.PRACTICE_REMINDERS_UNSUBSCRIBE_URL);
  leave.searchParams.set('u', row.ownerId);
  leave.searchParams.set('t', row.unsubscribeToken);
  const link = env.PRACTICE_REMINDERS_APP_URL;
  const text = '到了你设定的练习时间。\n\n打开个人中心查看计划，或继续今天的练习：\n' + link +
    '\n\n你收到这封邮件是因为你开启了每日练习提醒。关闭提醒：\n' + leave.href;
  return {
    FromEmailAddress: env.PRACTICE_REMINDERS_FROM,
    Destination: { ToAddresses: [email] },
    Content: { Simple: {
      Subject: { Charset: 'UTF-8', Data: '你的每日练习提醒' },
      Body: { Text: { Charset: 'UTF-8', Data: text }, Html: { Charset: 'UTF-8', Data:
        '<p>到了你设定的练习时间。</p><p><a href="' + html(link) + '">打开个人中心，继续今天的练习</a></p>' +
        '<p>你已开启每日练习提醒。<a href="' + html(leave.href) + '">关闭提醒</a></p>' } },
      Headers: [{ Name: 'List-Unsubscribe', Value: '<' + leave.href + '>' },
        { Name: 'List-Unsubscribe-Post', Value: 'List-Unsubscribe=One-Click' }]
    } }
  };
}

function nextDay(row, now, lastDay) {
  return nextReminderAt({ time: row.time, timeZone: row.timeZone, after: now, lastDay });
}

async function deliver(row, deps, env) {
  const { store, clock } = deps;
  const stamp = clock();
  const day = occurrenceDay(stamp, row.timeZone);
  const scheduledDay = occurrenceDay(row.nextAt, row.timeZone);
  if (scheduledDay !== day || (row.lastAttemptDay && row.lastAttemptDay >= day)) {
    return await store.change(row, { nextAt: nextDay(row, stamp, row.lastAttemptDay), deliveryStatus: 'skipped' }) ? 'skipped' : 'changed';
  }
  const following = nextDay(row, stamp, day);
  const retryAt = stamp + 2 * MINUTE;
  const retryToday = occurrenceDay(retryAt, row.timeZone) === day;
  let email;
  try {
    email = await deps.address(row);
  } catch {
    // No email handoff has happened; a transient identity lookup may be safely retried today.
    return await store.change(row, { nextAt: retryToday ? retryAt : following, deliveryStatus: 'identity_unavailable' }) ? 'identityUnavailable' : 'changed';
  }
  if (!email) {
    return await store.change(row, { nextAt: following, deliveryStatus: 'no_verified_email' }) ? 'noVerifiedEmail' : 'changed';
  }
  const message = messageFor(row, email, env);
  const claimId = (deps.makeId || randomUUID)();
  const claim = { nextAt: following, lastAttemptDay: day, deliveryId: claimId, deliveryStatus: 'dispatching' };
  if (!await store.change(row, claim)) return 'changed';
  const reserved = { ...row, ...claim };
  // A new revision, opt-out or account edit cancels pending sends up to the final network handoff.
  const latest = await store.get(row.ownerId);
  if (!latest?.enabled || latest.revision !== row.revision || latest.deliveryId !== claimId) return 'changed';
  if (occurrenceDay(clock(), row.timeZone) !== day) {
    await store.change(reserved, { deliveryStatus: 'skipped' }, claimId);
    return 'skipped';
  }
  let receipt;
  try {
    receipt = await deps.send(message);
  } catch (error) {
    if (throttled(error)) {
      // SES explicitly declined the send. Only this case can reopen today's claim.
      const retry = clock() + 2 * MINUTE;
      if (occurrenceDay(retry, row.timeZone) === day) {
        await store.change(reserved, { nextAt: retry, lastAttemptDay: row.lastAttemptDay ?? null,
          deliveryId: null, deliveryStatus: 'throttled' }, claimId);
      } else { await store.change(reserved, { deliveryStatus: 'throttled' }, claimId); }
      return 'throttled';
    }
    const status = error?.$metadata?.httpStatusCode;
    const outcome = status >= 400 && status < 500 ? 'rejected' : 'uncertain';
    await store.change(reserved, { deliveryStatus: outcome }, claimId);
    return outcome;
  }
  const outcome = receipt?.MessageId ? 'accepted' : 'uncertain';
  // SES has no per-request idempotency key. The close of a claim must never cause a second send.
  await store.change(reserved, { deliveryStatus: outcome }, claimId);
  return outcome;
}

export async function deliverDue(deps, env, context = {}) {
  if (!deliveryConfigured(env)) return { configured: false };
  const rate = Number(env.PRACTICE_REMINDERS_SENDS_PER_SECOND || 1);
  const interval = Math.ceil(1000 / (Number.isFinite(rate) && rate >= 1 ? Math.min(rate, 50) : 1));
  const cutoff = deps.clock();
  const stats = { configured: true, checked: 0, accepted: 0, skipped: 0, changed: 0, uncertain: 0,
    rejected: 0, throttled: 0, noVerifiedEmail: 0, identityUnavailable: 0, errors: 0 };
  let cursor, nextSlot = 0;
  do {
    if ((context.getRemainingTimeInMillis?.() ?? Infinity) < 9000) break;
    const page = await deps.store.due(cutoff, cursor);
    for (const candidate of page.rows) {
      const delay = Math.max(0, nextSlot - deps.clock());
      if ((context.getRemainingTimeInMillis?.() ?? Infinity) < 9000 + delay) return stats;
      if (delay) await (deps.sleep || wait)(delay);
      stats.checked++;
      try {
        const row = await deps.store.get(candidate.ownerId);
        if (!row?.enabled || row.dueBucket !== 'daily' || row.nextAt !== candidate.nextAt || row.nextAt > cutoff) continue;
        const outcome = await deliver(row, deps, env);
        stats[outcome]++;
        if (['accepted', 'uncertain', 'rejected', 'throttled'].includes(outcome)) nextSlot = deps.clock() + interval;
      } catch {
        // Keep one malformed record or transient DynamoDB error from stopping other accounts.
        stats.errors++;
      }
    }
    cursor = page.cursor;
  } while (cursor);
  return stats;
}

let production;
async function createDependencies(env) {
  const [{ DynamoDBClient, QueryCommand, GetItemCommand, UpdateItemCommand }, { marshall, unmarshall },
    { CognitoIdentityProviderClient, AdminGetUserCommand }, { SESv2Client, SendEmailCommand }] = await Promise.all([
    import('@aws-sdk/client-dynamodb'), import('@aws-sdk/util-dynamodb'),
    import('@aws-sdk/client-cognito-identity-provider'), import('@aws-sdk/client-sesv2')
  ]);
  const db = new DynamoDBClient({});
  const identity = new CognitoIdentityProviderClient({ maxAttempts: 2 });
  const ses = new SESv2Client({ maxAttempts: 1 });
  const table = env.PRACTICE_REMINDERS_TABLE;
  const store = {
    async due(now, cursor) {
      const page = await db.send(new QueryCommand({ TableName: table, IndexName: 'DueIndex',
        KeyConditionExpression: 'dueBucket = :bucket AND nextAt <= :now',
        ExpressionAttributeValues: marshall({ ':bucket': 'daily', ':now': now }),
        ProjectionExpression: 'ownerId, nextAt', ExclusiveStartKey: cursor, Limit: 40 }));
      return { rows: (page.Items || []).map(row => unmarshall(row)), cursor: page.LastEvaluatedKey };
    },
    async get(ownerId) {
      const result = await db.send(new GetItemCommand({ TableName: table, Key: marshall({ ownerId }), ConsistentRead: true }));
      return result.Item ? unmarshall(result.Item) : null;
    },
    async change(row, patch, claimId) {
      const values = { ':on': true, ':rev': row.revision, ':at': row.nextAt };
      const names = { '#on': 'enabled', '#rev': 'revision', '#at': 'nextAt' };
      const set = [], remove = [];
      for (const [field,value] of Object.entries(patch)) {
        const alias = '#u' + field;
        names[alias] = field;
        if (value === null) remove.push(alias);
        else { values[':v' + field] = value; set.push(alias + ' = :v' + field); }
      }
      let guard = '#on = :on AND #rev = :rev AND #at = :at';
      if (claimId) { guard += ' AND deliveryId = :claim'; values[':claim'] = claimId; }
      const update = [set.length ? 'SET ' + set.join(', ') : '', remove.length ? 'REMOVE ' + remove.join(', ') : ''].filter(Boolean).join(' ');
      try {
        await db.send(new UpdateItemCommand({ TableName: table, Key: marshall({ ownerId: row.ownerId }),
          UpdateExpression: update, ConditionExpression: guard, ExpressionAttributeNames: names, ExpressionAttributeValues: marshall(values) }));
        return true;
      } catch (error) { if (conditional(error)) return false; throw error; }
    }
  };
  return { store, clock: Date.now,
    async address(row) {
      if (!row.cognitoUsername) return null;
      let user;
      try {
        user = await identity.send(new AdminGetUserCommand({ UserPoolId: env.PRACTICE_REMINDERS_POOL_ID, Username: row.cognitoUsername }),
          { abortSignal: AbortSignal.timeout(4000) });
      } catch (e) { if (e?.name === 'UserNotFoundException') return null; throw e; }
      return verifiedDestination(row.ownerId, user);
    },
    send: message => ses.send(new SendEmailCommand(message), { abortSignal: AbortSignal.timeout(6000) })
  };
}

export function verifiedDestination(ownerId, user) {
  if (!user?.Enabled || !['CONFIRMED', 'EXTERNAL_PROVIDER'].includes(user.UserStatus)) return null;
  const attrs = Object.fromEntries((user.UserAttributes || []).map(a => [a.Name, a.Value]));
  return attrs.sub === ownerId && attrs.email_verified === 'true' && isMailbox(attrs.email) ? attrs.email : null;
}

/**
 * 处理定时触发的派送任务。发送前核对订阅和已验证邮箱，在执行时间耗尽前结束本轮扫描。
 * @param {Object} _event 定时触发事件。任务范围由存储中的到期时间决定。
 * @param {Object} context Lambda 执行上下文，通过 getRemainingTimeInMillis 取得剩余时间。
 * @returns {Promise<{configured: boolean, checked?: number, accepted?: number, skipped?: number, changed?: number, uncertain?: number, rejected?: number, throttled?: number, noVerifiedEmail?: number, identityUnavailable?: number, errors?: number}>} 未启用时返回 configured 为 false。启用时还返回本次扫描及各类投递结果计数。
 */
export async function handler(_event, context) {
  if (!deliveryConfigured(process.env)) return { configured: false };
  production ||= await createDependencies(process.env);
  const summary = await deliverDue(production, process.env, context);
  console.info('practice_reminder_tick', summary);
  return summary;
}
