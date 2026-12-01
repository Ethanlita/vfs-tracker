import { it } from 'vitest';
import assert from 'node:assert/strict';
import {
    createPracticeQuotaStore, readPracticeCoachQuota, reservePracticeCoachPoints,
    commitPracticeCoachPoints, releasePracticeCoachPoints,
} from '../../../lambda-functions/gemini-proxy/practiceCoachQuota.mjs';

const start = Date.UTC(2026, 0, 1, 9);
const minute = 60_000;
const day = 24 * 60 * minute;

function fixture(initial = {}, limit = 24) {
    let now = start;
    const rows = new Map([['alice', structuredClone(initial)], ['bob', {}]]);
    const store = {
        async read(userId) {
            return rows.has(userId) ? structuredClone(rows.get(userId)) : null;
        },
        async replace(userId, before, entries) {
            const row = rows.get(userId);
            if (!row || row.revision !== before.revision || row.count !== before.count || row.end !== before.end
                || row.accountLimit !== before.accountLimit) return false;
            rows.set(userId, { ...row, revision: (row.revision ?? 0) + 1, entries: structuredClone(entries) });
            return true;
        },
    };
    const options = { store, limit, now: () => now };
    const api = {
        rows, store, options,
        advance: ms => { now += ms; },
        read: (userId = 'alice') => readPracticeCoachQuota({ userId }, options),
        reserve: (requestId, cost, modelId = 'standard', userId = 'alice') =>
            reservePracticeCoachPoints({ userId, requestId, modelId, cost }, options),
        commit: (requestId, lease) =>
            commitPracticeCoachPoints({ userId: 'alice', requestId, reservationToken: lease.reservationToken }, options),
        release: (requestId, lease) =>
            releasePracticeCoachPoints({ userId: 'alice', requestId, reservationToken: lease.reservationToken }, options),
    };
    return api;
}

it('uses one budget for all model weights on an account, with separate accounts and a read-only snapshot', async () => {
    const f = fixture();
    const empty = await f.read();
    assert.deepEqual(empty, { ok: true, status: 200, limit: 24, used: 0, remaining: 24, nextResetAt: null });
    assert.deepEqual(f.rows.get('alice'), {});
    await f.reserve('a', 8, 'premium');
    await f.reserve('b', 2, 'light');
    assert.equal((await f.read()).used, 10);
    assert.equal((await f.read('bob')).used, 0);
    assert.equal((await f.reserve('a', 8, 'premium', 'bob')).used, 8);
    const denied = await f.reserve('c', 15);
    assert.equal(denied.status, 429);
    assert.equal(denied.remaining, 14);
    assert.equal(denied.nextResetAt, new Date(start + 5 * minute).toISOString());
});

it('starts a rolling 24-hour expiry per committed decision and expires each at its exact boundary', async () => {
    const f = fixture();
    const first = await f.reserve('a', 2);
    f.advance(minute);
    assert.equal((await f.commit('a', first)).used, 2);
    f.advance(9 * minute);
    const second = await f.reserve('b', 6);
    await f.commit('b', second);
    const next = new Date(start + minute + day).toISOString();
    assert.equal((await f.read()).nextResetAt, next);
    f.advance(day - 9 * minute - 1);
    assert.equal((await f.read()).used, 8);
    f.advance(1);
    assert.equal((await f.read()).used, 6);
    f.advance(9 * minute);
    assert.equal((await f.read()).used, 0);
});

it('refunds failures, lets the same request retry, and never lets an old refund cancel a newer lease', async () => {
    const f = fixture({}, 8);
    const old = await f.reserve('once', 8);
    assert.equal((await f.release('once', old)).remaining, 8);
    assert.equal((await f.release('once', old)).used, 0);
    const fresh = await f.reserve('once', 8);
    assert.notEqual(fresh.reservationToken, old.reservationToken);
    assert.equal((await f.release('once', old)).status, 409);
    assert.equal((await f.commit('once', old)).status, 409);
    assert.equal((await f.commit('once', fresh)).used, 8);
    f.advance(minute);
    assert.equal((await f.commit('once', fresh)).nextResetAt, new Date(start + day).toISOString());
    assert.equal((await f.release('once', fresh)).status, 409);
    const duplicate = await f.reserve('once', 1, 'other');
    assert.equal(duplicate.reason, 'coach_request_completed');
    assert.equal(duplicate.used, 8);
    assert.ok(!Object.hasOwn(duplicate, 'reservationToken'));
});

it('recovers abandoned holds and ignores a late commit from a timed-out model call', async () => {
    const f = fixture();
    const hold = await f.reserve('aborted', 8);
    f.advance(5 * minute - 1);
    assert.equal((await f.read()).remaining, 16);
    f.advance(1);
    assert.equal((await f.read()).remaining, 24);
    assert.equal((await f.commit('aborted', hold)).status, 409);
    const retry = await f.reserve('aborted', 8);
    assert.equal((await f.commit('aborted', retry)).used, 8);
    assert.equal(f.rows.get('alice').entries.length, 1);
});

it('admits only the affordable distinct requests under simultaneous reserve and never double-charges a UUID', async () => {
    const f = fixture({}, 8);
    const contenders = await Promise.all(['first', 'second', 'third', 'fourth'].map(id => f.reserve(id, 4)));
    assert.equal(contenders.filter(r => r.ok).length, 2);
    assert.equal(contenders.filter(r => r.status === 429).length, 2);
    assert.equal((await f.read()).remaining, 0);
    const g = fixture();
    const same = await Promise.all(Array.from({ length: 5 }, () => g.reserve('one', 6)));
    assert.equal(same.filter(r => r.ok).length, 1);
    assert.equal(same.filter(r => r.reason === 'coach_request_in_progress').length, 4);
    assert.equal((await g.read()).used, 6);
});

it('handles a DynamoDB conditional retry after a successful but unacknowledged reservation', async () => {
    const f = fixture();
    const replace = f.store.replace;
    let first = true;
    f.store.replace = async (...args) => {
        const saved = await replace(...args);
        if (first) { first = false; return false; }
        return saved;
    };
    const result = await f.reserve('retry', 8);
    assert.equal(result.ok, true);
    assert.equal((await f.commit('retry', result)).used, 8);
});

it('honors old fixed-window counters through their recorded expiry, even after lowering the cap', async () => {
    const f = fixture({ count: 12, end: start + minute }, 8);
    const first = await f.read();
    assert.deepEqual([first.used, first.remaining, first.nextResetAt], [12, 0, new Date(start + minute).toISOString()]);
    assert.equal((await f.reserve('c', 1)).status, 429);
    f.advance(minute);
    assert.equal((await f.reserve('c', 4)).remaining, 4);
    assert.equal(f.rows.get('alice').count, 12);
});

it('fails closed on missing users, invalid costs, broken storage, or invalid stored counters', async () => {
    const f = fixture();
    assert.equal((await f.read('missing')).status, 403);
    assert.equal((await f.read('')).status, 401);
    for (const cost of [0, -1, 1.5, '1', Infinity]) assert.equal((await f.reserve('a', cost)).status, 400);
    assert.equal((await f.reserve('id has spaces', 1)).status, 400);
    assert.equal((await f.read()).used, 0);
    await assert.rejects(fixture({ revision: 2, entries: {} }).read(), /ledger/);
    await assert.rejects(fixture({ count: -1, end: start + minute }).read(), /legacy/);
    await assert.rejects(fixture({}, -1).read(), /limit/);
    await assert.rejects(fixture({ accountLimit: '8' }).read(), /account/);
    f.store.read = async () => { throw new Error('db offline'); };
    await assert.rejects(f.read(), /db offline/);
});

it('uses a strong DynamoDB read, checks both generations of quota on every write, and leaves profile data alone', async () => {
    class Command { constructor(input) { this.input = input; } }
    class Get extends Command {}
    class Update extends Command {}
    const commands = [];
    let err;
    const client = { async send(cmd) {
        commands.push(cmd);
        if (err) throw err;
        return cmd instanceof Get ? { Item: { userId: 'alice', practiceCoachQuotaCount: 3, practiceCoachQuotaUntil: start } } : {};
    } };
    const store = createPracticeQuotaStore({ client, GetItemCommand: Get, UpdateItemCommand: Update,
        marshall: x => x, unmarshall: x => x }, 'TestUsers');
    const row = await store.read('alice');
    assert.equal(commands[0].input.ConsistentRead, true);
    assert.deepEqual(commands[0].input.Key, { userId: 'alice' });
    assert.equal(await store.replace('alice', row, []), true);
    const update = commands[1].input;
    assert.equal(update.TableName, 'TestUsers');
    assert.equal(update.UpdateExpression, 'SET #entries = :entries, #revision = :next');
    assert.match(update.ConditionExpression, /attribute_exists\(#user\)/);
    assert.match(update.ConditionExpression, /attribute_not_exists\(#revision\)/);
    assert.match(update.ConditionExpression, /#count = :count/);
    assert.match(update.ConditionExpression, /#end = :end/);
    assert.match(update.ConditionExpression, /attribute_not_exists\(#accountLimit\)/);
    assert.equal(update.ExpressionAttributeNames['#accountLimit'], 'practiceCoachDailyPoints');
    assert.equal(update.ExpressionAttributeValues[':count'], 3);
    await store.replace('alice', { revision: 2, accountLimit: 0 }, []);
    assert.match(commands[2].input.ConditionExpression, /#accountLimit = :accountLimit/);
    assert.equal(commands[2].input.ExpressionAttributeValues[':accountLimit'], 0);
    assert.match(commands[2].input.ConditionExpression, /#revision = :revision/);
    assert.equal(commands[2].input.ExpressionAttributeValues[':next'], 3);
    err = Object.assign(new Error(), { name: 'ConditionalCheckFailedException' });
    assert.equal(await store.replace('alice', row, []), false);
    err = new Error('access denied');
    await assert.rejects(store.replace('alice', row, []), /access denied/);
});

it('applies per-account overrides, including zero, before reserving and even after a concurrent admin change', async () => {
    const f = fixture({ accountLimit: 8 }, 0);
    const first = await f.reserve('before-pause', 4);
    const second = await f.reserve('refundable', 4);
    assert.equal(first.limit, 8);
    f.rows.get('alice').accountLimit = 0;
    assert.equal((await f.read()).remaining, 0);
    assert.equal((await f.commit('before-pause', first)).limit, 0);
    assert.equal((await f.release('refundable', second)).used, 4);
    assert.equal((await f.reserve('after-pause', 1)).status, 429);
    assert.equal((await f.read('bob')).limit, 0);
    const g = fixture({ accountLimit: 40 }, 24);
    delete g.rows.get('alice').accountLimit;
    assert.equal((await g.read()).limit, 24);
    const replace = g.store.replace;
    g.store.replace = async (...args) => {
        g.rows.get('alice').accountLimit = 0;
        return replace(...args);
    };
    const denied = await g.reserve('concurrent-change', 1);
    assert.equal(denied.status, 429);
    assert.equal(denied.limit, 0);
    assert.equal(denied.used, 0);
});
