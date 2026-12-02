/** Account-bound defaults, opt-in and safe DynamoDB updates for daily practice email. */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { isMailbox, nextReminderAt } from './schedule.mjs';

const timeIsValid = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
const subjectIsValid = value => typeof value === 'string' && /^[a-zA-Z0-9:_-]{1,128}$/.test(value);
const validToken = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(value);
const secureToken = () => randomBytes(32).toString('base64url');

function zoneIsValid(value) {
  if (typeof value !== 'string' || value.length > 96 || !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(value)) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: value }).format(0); return true; }
  catch { return false; }
}

export function problem(code, status = 400) {
  return Object.assign(new Error(code), { code, status });
}

function identity(claims) {
  if (!subjectIsValid(claims?.sub)) throw problem('authentication_required', 401);
  const name = claims['cognito:username'] || claims.username;
  const username = typeof name === 'string' && name.length <= 256 && !/[\x00-\x1f\x7f]/.test(name) ? name : null;
  const email = typeof claims.email === 'string' && isMailbox(claims.email) ? claims.email : null;
  const verified = Boolean(email && (claims.email_verified === true || claims.email_verified === 'true'));
  return { ownerId: claims.sub, username, verified, email };
}

function view(row, user, available) {
  const maskedEmail = user.email ? user.email.slice(0, 1) + '•••@' + user.email.split('@').at(-1) : null;
  return {
    enabled: row?.enabled === true,
    localTime: row?.time ?? '19:00',
    timeZone: row?.timeZone ?? null,
    revision: row?.revision ?? 0,
    maskedEmail, verified: user.verified,
    available: Boolean(available),
    nextSendAt: row?.enabled && Number.isSafeInteger(row.nextAt) ? new Date(row.nextAt).toISOString() : null,
  };
}

export function runtimeAvailable(env) {
  return env.PRACTICE_REMINDERS_AVAILABLE === 'true' && isMailbox(env.PRACTICE_REMINDERS_FROM ?? '');
}

function validateSet(input) {
  if (Object.keys(input).some(key => !['action', 'enabled', 'localTime', 'timeZone', 'expectedRevision', 'consent'].includes(key)) ||
      typeof input.enabled !== 'boolean' || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0 ||
      input.expectedRevision >= Number.MAX_SAFE_INTEGER || (input.consent !== undefined && typeof input.consent !== 'boolean')) {
    throw problem('invalid_reminder_request');
  }
  if (input.localTime !== undefined && !timeIsValid(input.localTime)) throw problem('invalid_reminder_time');
  if (input.timeZone !== undefined && !zoneIsValid(input.timeZone)) throw problem('invalid_reminder_timezone');
}

function deactivate(row, now) {
  const next = { ...row, enabled: false, revision: row.revision + 1, updatedAt: now };
  for (const key of ['dueBucket', 'nextAt', 'unsubscribeToken', 'deliveryId', 'deliveryStatus', 'consentedAt']) delete next[key];
  return next;
}

export async function runReminderSettings(claims, input, options = {}) {
  const user = identity(claims);
  if (!input || Array.isArray(input) || typeof input !== 'object') throw problem('invalid_reminder_request');
  const available = options.available ?? runtimeAvailable(process.env);
  const store = options.store ?? await reminderStore();
  if (input.action === 'get' && Object.keys(input).length === 1) return view(await store.read(user.ownerId), user, available);
  if (input.action !== 'set') throw problem('invalid_reminder_request');
  validateSet(input);

  const now = options.now?.() ?? Date.now();
  for (let attempt = 0; attempt < 3; attempt++) {
    const previous = await store.read(user.ownerId);
    const revision = previous?.revision ?? 0;
    if (revision !== input.expectedRevision) throw problem('reminder_revision_conflict', 409);
    const enabled = previous?.enabled === true;
    const time = input.localTime ?? previous?.time ?? '19:00';
    const zone = input.timeZone ?? previous?.timeZone ?? null;
    if (input.enabled && !available) throw problem('reminder_unavailable', 503);
    if (input.enabled && (!user.verified || !user.username)) throw problem('verified_email_required', 409);
    if (input.enabled && !zoneIsValid(zone)) throw problem('invalid_reminder_timezone');
    if (input.enabled && !enabled && input.consent !== true) throw problem('reminder_consent_required');
    if (enabled === input.enabled && time === (previous?.time ?? '19:00') && zone === (previous?.timeZone ?? null)) {
      return view(previous, user, available);
    }
    const base = { ...previous, ownerId: user.ownerId, revision, time, timeZone: zone };
    let next;
    if (!input.enabled) {
      next = deactivate(base, now);
    } else {
      next = { ...base, enabled: true, cognitoUsername: user.username,
        revision: revision + 1, updatedAt: now, dueBucket: 'daily',
        nextAt: nextReminderAt({ time, timeZone: zone, after: now, lastDay: previous?.lastAttemptDay }),
        unsubscribeToken: enabled ? previous.unsubscribeToken : (options.token ?? secureToken)(),
        consentedAt: enabled ? previous.consentedAt : now };
      if (!validToken(next.unsubscribeToken)) throw problem('reminder_state_invalid', 503);
      delete next.deliveryId;
      delete next.deliveryStatus;
    }
    if (await store.save(user.ownerId, previous, next)) return view(next, user, available);
    // A worker may have consumed today's slot while the user was editing. Recompute from its day.
  }
  throw problem('reminder_revision_conflict', 409);
}

/** Token holders can only disable this single, current consent epoch. */
export async function unsubscribe(ownerId, token, options = {}) {
  if (!subjectIsValid(ownerId) || !validToken(token)) throw problem('invalid_unsubscribe_link');
  const store = options.store ?? await reminderStore();
  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await store.read(ownerId);
    if (!row?.enabled || !validToken(row.unsubscribeToken) ||
        !timingSafeEqual(Buffer.from(token), Buffer.from(row.unsubscribeToken))) return;
    if (await store.save(ownerId, row, deactivate(row, options.now?.() ?? Date.now()))) return;
  }
  throw problem('reminder_revision_conflict', 409);
}

let productionStore;
export async function reminderStore() {
  const table = process.env.PRACTICE_REMINDERS_TABLE;
  if (!table) throw problem('reminder_unavailable', 503);
  if (productionStore) return productionStore;
  const [{ DynamoDBClient, GetItemCommand, UpdateItemCommand }, { marshall, unmarshall }] = await Promise.all([
    import('@aws-sdk/client-dynamodb'), import('@aws-sdk/util-dynamodb'),
  ]);
  const client = new DynamoDBClient({});
  const mutableFields = ['enabled', 'revision', 'time', 'timeZone', 'updatedAt', 'cognitoUsername', 'dueBucket', 'nextAt',
    'unsubscribeToken', 'deliveryId', 'deliveryStatus', 'consentedAt'];
  productionStore = {
    async read(ownerId) {
      const result = await client.send(new GetItemCommand({ TableName: table, Key: marshall({ ownerId }), ConsistentRead: true }));
      return result.Item ? unmarshall(result.Item) : null;
    },
    async save(ownerId, previous, next) {
      const names = {}, values = {}, sets = [], removes = [];
      for (const key of mutableFields) {
        names['#' + key] = key;
        if (next[key] == null) { removes.push('#' + key); continue; }
        values[':' + key] = next[key];
        sets.push('#' + key + ' = :' + key);
      }
      let condition = 'attribute_not_exists(#revision)';
      if (previous) {
        values[':previousRevision'] = previous.revision;
        names['#day'] = 'lastAttemptDay';
        condition = '#revision = :previousRevision AND ';
        if (previous.lastAttemptDay != null) {
          condition += '#day = :previousDay';
          values[':previousDay'] = previous.lastAttemptDay;
        } else condition += 'attribute_not_exists(#day)';
      }
      try {
        await client.send(new UpdateItemCommand({ TableName: table, Key: marshall({ ownerId }),
          UpdateExpression: 'SET ' + sets.join(', ') + (removes.length ? ' REMOVE ' + removes.join(', ') : ''),
          ConditionExpression: condition, ExpressionAttributeNames: names, ExpressionAttributeValues: marshall(values) }));
        return true;
      } catch (error) {
        if (error?.name === 'ConditionalCheckFailedException') return false;
        throw error;
      }
    },
  };
  return productionStore;
}
