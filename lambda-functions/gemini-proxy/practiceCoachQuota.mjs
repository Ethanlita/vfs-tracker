/** Per-account rolling practice credits. Only a server-validated decision becomes a 24-hour charge. */
import { randomUUID } from 'node:crypto';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOLD_MS = 5 * 60 * 1000;
const MAX_LIMIT = 1000;
const MAX_ATTEMPTS = 12;
const idPattern = /^[A-Za-z0-9_-]{1,96}$/;
let defaultStore;

function positiveInteger(value, max) {
    return Number.isSafeInteger(value) && value > 0 && value <= max;
}

function configuredLimit(override) {
    const value = override ?? process.env.PRACTICE_COACH_DAILY_POINTS ?? 24;
    if ((typeof value !== 'string' && typeof value !== 'number') || (typeof value === 'string' && !/^\d+$/.test(value))
        || !Number.isSafeInteger(Number(value)) || Number(value) < 0 || Number(value) > MAX_LIMIT) {
        throw new RangeError('invalid_practice_quota_limit');
    }
    return Number(value);
}

/** Only these projected attributes are read or compared. Other account settings can change independently. */
export function createPracticeQuotaStore({ client, GetItemCommand, UpdateItemCommand, marshall, unmarshall }, tableName) {
    const names = {
        '#user': 'userId', '#revision': 'practiceCoachPointsRevision', '#entries': 'practiceCoachPoints',
        '#count': 'practiceCoachQuotaCount', '#end': 'practiceCoachQuotaUntil', '#accountLimit': 'practiceCoachDailyPoints',
    };
    return {
        async read(userId) {
            const result = await client.send(new GetItemCommand({
                TableName: tableName, Key: marshall({ userId }), ConsistentRead: true,
                ProjectionExpression: '#user, #revision, #entries, #count, #end, #accountLimit', ExpressionAttributeNames: names,
            }));
            if (!result.Item) return null;
            const row = unmarshall(result.Item);
            return {
                revision: row.practiceCoachPointsRevision, entries: row.practiceCoachPoints,
                count: row.practiceCoachQuotaCount, end: row.practiceCoachQuotaUntil, accountLimit: row.practiceCoachDailyPoints,
            };
        },
        async replace(userId, before, entries) {
            // Check legacy fields too, so old and new Lambda versions may overlap during rollout.
            const conditions = ['attribute_exists(#user)'];
            const values = { ':next': (before.revision ?? 0) + 1, ':entries': entries };
            for (const field of ['revision', 'count', 'end', 'accountLimit']) {
                if (before[field] === undefined) {
                    conditions.push('attribute_not_exists(#' + field + ')');
                } else {
                    conditions.push('#' + field + ' = :' + field);
                    values[':' + field] = before[field];
                }
            }
            try {
                await client.send(new UpdateItemCommand({
                    TableName: tableName, Key: marshall({ userId }),
                    UpdateExpression: 'SET #entries = :entries, #revision = :next',
                    ConditionExpression: conditions.join(' AND '),
                    ExpressionAttributeNames: names, ExpressionAttributeValues: marshall(values),
                }));
                return true;
            } catch (error) {
                if (error.name === 'ConditionalCheckFailedException') return false;
                throw error;
            }
        },
    };
}

async function loadStore() {
    const [{ DynamoDBClient, GetItemCommand, UpdateItemCommand }, { marshall, unmarshall }] = await Promise.all([
        import('@aws-sdk/client-dynamodb'), import('@aws-sdk/util-dynamodb'),
    ]);
    return createPracticeQuotaStore({ client: new DynamoDBClient({}), GetItemCommand, UpdateItemCommand, marshall, unmarshall },
        process.env.USERS_TABLE || 'VoiceFemUsers');
}

function fail(status, reason) {
    return { ok: false, status, reason };
}

function activeEntries(row, now) {
    if (row.revision === undefined && row.entries === undefined) return [];
    if (!positiveInteger(row.revision, Number.MAX_SAFE_INTEGER - 1) || !Array.isArray(row.entries)) {
        throw new Error('invalid_practice_quota_ledger');
    }
    const ids = new Set();
    for (const entry of row.entries) {
        if (!entry || typeof entry.id !== 'string' || !idPattern.test(entry.id) || ids.has(entry.id)
            || typeof entry.token !== 'string' || !idPattern.test(entry.token)
            || !positiveInteger(entry.cost, MAX_LIMIT) || !Number.isSafeInteger(entry.until)
            || !['held', 'charged'].includes(entry.state)) throw new Error('invalid_practice_quota_entry');
        ids.add(entry.id);
    }
    return row.entries.filter(entry => entry.until > now);
}

function balance(row, entries, now, limit) {
    let used = 0;
    let earliest = Infinity;
    // The previous implementation retained only an aggregate count and its fixed expiry.
    // Preserve each old call as one point until that original expiry; its individual timestamp is unavailable.
    if (row.count !== undefined || row.end !== undefined) {
        if (!Number.isSafeInteger(row.end) || row.end < 0 || !Number.isSafeInteger(row.count) || row.count < 0) {
            throw new Error('invalid_legacy_practice_quota');
        }
        if (row.end > now && row.count > 0) {
            used = row.count;
            earliest = row.end;
        }
    }
    for (const entry of entries) {
        used += entry.cost;
        earliest = Math.min(earliest, entry.until);
    }
    return { limit, used, remaining: Math.max(0, limit - used),
        nextResetAt: Number.isFinite(earliest) ? new Date(earliest).toISOString() : null };
}

function chooseChange(action, input, entries, quota, now, token) {
    const entry = entries.find(item => item.id === input.requestId);
    if (action === 'reserve') {
        // A retried DynamoDB write may already have installed this invocation's own lease.
        if (entry?.token === token && entry.state === 'held') return { result: { ok: true, status: 200, reservationToken: token } };
        if (entry) return { result: fail(409, entry.state === 'held' ? 'coach_request_in_progress' : 'coach_request_completed') };
        if (input.cost > quota.remaining) return { result: fail(429, 'coach_quota_reached') };
        return {
            entries: [...entries, { id: input.requestId, token, cost: input.cost, state: 'held', until: now + HOLD_MS }],
            result: { ok: true, status: 200, reservationToken: token },
        };
    }
    // Repeated release is safe, but cannot release a newer lease or undo a completed decision.
    if (action === 'release' && !entry) return { result: { ok: true, status: 200 } };
    if (!entry || entry.token !== input.reservationToken) return { result: fail(409, 'coach_reservation_expired') };
    if (action === 'release') {
        if (entry.state === 'charged') return { result: fail(409, 'coach_request_completed') };
        return { entries: entries.filter(item => item !== entry), result: { ok: true, status: 200 } };
    }
    if (entry.state === 'charged') return { result: { ok: true, status: 200 } };
    return { entries: entries.map(item => item === entry ? { ...item, state: 'charged', until: now + DAY_MS } : item),
        result: { ok: true, status: 200 } };
}

async function operate(action, input, options = {}) {
    if (!input || typeof input.userId !== 'string' || !input.userId.trim()) return fail(401, 'authentication_required');
    if (action !== 'read' && (typeof input.requestId !== 'string' || !idPattern.test(input.requestId))) {
        return fail(400, 'invalid_coach_request_id');
    }
    if (action === 'reserve' && (!positiveInteger(input.cost, MAX_LIMIT)
        || typeof input.modelId !== 'string' || !input.modelId.trim())) return fail(400, 'invalid_coach_model');
    if (['release', 'commit'].includes(action)
        && (typeof input.reservationToken !== 'string' || !idPattern.test(input.reservationToken))) {
        return fail(400, 'invalid_coach_reservation');
    }
    const globalLimit = configuredLimit(options.limit);
    const store = options.store ?? await (defaultStore ??= loadStore());
    const clock = options.now ?? Date.now;
    const token = action === 'reserve' ? randomUUID() : null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const row = await store.read(input.userId);
        if (!row) return fail(403, 'coach_account_unavailable');
        const limit = row.accountLimit === undefined ? globalLimit : row.accountLimit;
        if (!Number.isSafeInteger(limit) || limit < 0 || limit > MAX_LIMIT) throw new Error('invalid_account_practice_quota');
        const now = clock();
        const entries = activeEntries(row, now);
        const quota = balance(row, entries, now, limit);
        if (action === 'read') return { ok: true, status: 200, ...quota };
        const change = chooseChange(action, input, entries, quota, now, token);
        if (!change.entries) return { ...change.result, ...quota };
        if (await store.replace(input.userId, row, change.entries)) {
            return { ...change.result, ...balance(row, change.entries, now, limit) };
        }
        // Stagger independent Lambda invocations after a conditional write conflict.
        if (attempt + 1 < MAX_ATTEMPTS) {
            const delay = Math.floor(Math.random() * Math.min(80, 3 * 2 ** attempt));
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }
    return fail(503, 'coach_quota_busy');
}

/** Cost must come from the server's model catalog. Never expose the reservation token to a client. */
export const reservePracticeCoachPoints = (input, options) => operate('reserve', input, options);
export const commitPracticeCoachPoints = (input, options) => operate('commit', input, options);
export const releasePracticeCoachPoints = (input, options) => operate('release', input, options);
export const readPracticeCoachQuota = (input, options) => operate('read', input, options);
