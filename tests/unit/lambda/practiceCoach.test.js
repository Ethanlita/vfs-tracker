/** @file 练习教练的受限请求、模型输出和并发配额回归。 */
import { it } from 'vitest';
import assert from 'node:assert/strict';
import { CoachProviderError, resolveAnthropicConfig, generateAnthropicCoach } from '../../../lambda-functions/gemini-proxy/anthropicCoach.mjs';
import { runCoach, reserveAllowance } from '../../../lambda-functions/gemini-proxy/practiceCoach.mjs';

function request() {
    return {
        mode: 'practice_coach', trigger: 'stuck',
        summary: { currentCardId: 'anchor-ab', quality: 'ok', effort: 'easy', preference: 'B',
            goalFit: 'closer', intent: 'switch', completedRounds: 2 },
        eligibleChoices: [{ action: 'redo', cardId: 'anchor-ab' }, { action: 'switch', cardId: 'word-contrast' }],
    };
}

function services(raw = '{"action":"switch","cardId":"word-contrast"}') {
    const calls = [];
    return {
        calls,
        async reserve(id) { calls.push(['reserve', id]); return true; },
        async generate(prompt) { calls.push(['generate', prompt]); return { text: raw, provider: 'gemini', model: 'gemini-test' }; },
        onFailure(stage) { calls.push(['failure', stage]); },
    };
}

it('uses the model only after authorization and returns exactly an offered choice', async () => {
    const deps = services();
    const response = await runCoach(request(), 'account-private-123', deps);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { success: true, provider: 'gemini', model: 'gemini-test', decision: { action: 'switch', cardId: 'word-contrast' } });
    assert.equal(deps.calls[0][0], 'reserve');
    assert.equal(deps.calls[1][0], 'generate');
    assert.ok(deps.calls[1][1].includes('anchor-ab'));
    assert.ok(!deps.calls[1][1].includes('account-private-123'));
    const guest = services();
    assert.equal((await runCoach(request(), '', guest)).status, 401);
    assert.equal(guest.calls.length, 0);
});

it('rejects unreviewed choices, excess fields and free text before any cloud call', async () => {
    const changes = [
        b => { b.prompt = 'arbitrary prompt'; },
        b => { b.summary.audio = 'some-bytes'; },
        b => { b.summary.currentCardId = 'foreign-card'; },
        b => { b.summary.effort = 'some free text'; },
        b => { b.summary.completedRounds = 100; },
        b => { b.summary.completedRounds = '5'; },
        b => { b.trigger = 'page-loaded'; },
        b => { b.eligibleChoices = []; },
        b => { b.eligibleChoices.push(b.eligibleChoices[0]); },
        b => { b.eligibleChoices[1] = { action: 'switch', cardId: 'anchor-ab' }; },
        b => { b.eligibleChoices[1] = { action: 'redo', cardId: 'phrase-focus' }; },
        b => { b.eligibleChoices[1] = { action: 'transfer', cardId: 'phrase-focus' }; },
        b => { b.eligibleChoices[1] = { action: 'advance', cardId: 'rest' }; },
        b => { b.eligibleChoices[1] = { action: 'pause', cardId: 'transfer-read' }; },
        b => { b.eligibleChoices[1] = { action: 'switch', cardId: 'toString' }; },
        b => { b.eligibleChoices[0].clipUrl = 'https://invalid.example/'; },
    ];
    for (const change of changes) {
        const b = request();
        change(b);
        const deps = services();
        assert.equal((await runCoach(b, 'member', deps)).status, 400);
        assert.equal(deps.calls.length, 0);
    }
});

it('leaves pain, high effort, insufficient coverage, explicit pause and single-choice cases local', async () => {
    for (const overrides of [{ effort: 'pain' }, { effort: 'high' }, { quality: 'insufficient' }, { intent: 'pause' }]) {
        const b = request();
        Object.assign(b.summary, overrides);
        const deps = services();
        assert.equal((await runCoach(b, 'member', deps)).status, 422);
        assert.equal(deps.calls.length, 0);
    }
    const b = request();
    b.eligibleChoices.pop();
    const deps = services();
    assert.equal((await runCoach(b, 'member', deps)).status, 422);
    assert.equal(deps.calls.length, 0);
});

it('rejects malformed, unsolicited, cross-paired or free-text model responses', async () => {
    for (const raw of [
        'not JSON', 'a'.repeat(513), 'null', '{"action":"advance","cardId":"transfer-read"}',
        '{"action":"switch","cardId":"anchor-ab"}',
        '{"action":"switch","cardId":"word-contrast","message":"unsolicited content"}',
    ]) {
        const deps = services(raw);
        const r = await runCoach(request(), 'member', deps);
        assert.equal(r.status, 422);
        assert.deepEqual(r.body, { success: false, error: 'invalid_coach_decision' });
        assert.equal(deps.calls.at(-1)[1], 'decision');
    }
});

it('does not call the provider after throttling or a storage failure, or echo provider failures', async () => {
    const exhausted = services();
    exhausted.reserve = () => false;
    assert.equal((await runCoach(request(), 'member', exhausted)).status, 429);
    assert.equal(exhausted.calls.length, 0);
    const dbFailure = services();
    dbFailure.reserve = () => { throw new Error('private detail'); };
    assert.equal((await runCoach(request(), 'member', dbFailure)).status, 503);
    assert.deepEqual(dbFailure.calls, [['failure', 'quota']]);
    const modelFailure = services();
    modelFailure.generate = () => { throw new Error('private detail'); };
    assert.deepEqual((await runCoach(request(), 'member', modelFailure)).body, { success: false, error: 'provider_unavailable' });
});

it('allows only the configured number of concurrent attempts and starts a fresh window after expiry', async () => {
    let count = 0, end = 0;
    async function atomicUpdate({ update, condition, values }) {
        assert.ok(condition.includes('attribute_exists(#user)'));
        if (update.startsWith('ADD') && end > values[':now'] && count < values[':limit']) {
            count++;
            return;
        }
        if (update.startsWith('SET') && end <= values[':now']) {
            count = 1;
            end = values[':end'];
            return;
        }
        throw Object.assign(new Error(), { name: 'ConditionalCheckFailedException' });
    }
    const attempts = Array.from({ length: 12 }, () => reserveAllowance(atomicUpdate, 1000, 3000, 3));
    assert.equal((await Promise.all(attempts)).filter(Boolean).length, 3);
    assert.equal(count, 3);
    assert.equal(await reserveAllowance(atomicUpdate, 3999, 3000, 3), false);
    assert.equal(await reserveAllowance(atomicUpdate, 4000, 3000, 3), true);
    assert.equal(count, 1);
});

it('accepts only a bounded same-target A/B summary when both takes are usable', async () => {
    const evidence = { targetId: 'di4', clips: ['A', 'B'], pitchDirection: 'higher', deltaSt: 1.5 };
    for (const deltaSt of [1.5, 0, -12, 12, null]) {
        const b = request();
        b.summary.evidence = { ...evidence, deltaSt };
        const deps = services();
        assert.equal((await runCoach(b, 'member', deps)).status, 200);
        assert.ok(deps.calls[1][1].includes('"targetId":"di4"'));
    }
    const invalid = [
        { clips: ['B', 'A'] }, { clips: ['A'] }, { targetId: 'arbitrary text' },
        { pitchDirection: 'incorrect' }, { deltaSt: '2' }, { deltaSt: 1.25 }, { deltaSt: 12.5 },
        { deltaSt: Infinity }, { deltaSt: NaN }, { clipUrl: 'https://invalid.example/clip' },
    ];
    for (const override of invalid) {
        const b = request();
        b.summary.evidence = { ...evidence, ...override };
        const deps = services();
        assert.equal((await runCoach(b, 'member', deps)).status, 400);
        assert.equal(deps.calls.length, 0);
    }
    const b = request();
    b.summary.quality = 'unknown';
    b.summary.evidence = evidence;
    const deps = services();
    assert.equal((await runCoach(b, 'member', deps)).status, 400);
    assert.equal(deps.calls.length, 0);
});

it('allows direct first-round transfer from either the anchor or short word to an unfamiliar phrase', async () => {
    for (const currentCardId of ['anchor-ab', 'word-contrast']) {
        const b = request();
        Object.assign(b.summary, { currentCardId, completedRounds: 1, intent: 'continue' });
        b.eligibleChoices = [{ action: 'redo', cardId: currentCardId }, { action: 'transfer', cardId: 'transfer-read' }];
        const deps = services('{"action":"transfer","cardId":"transfer-read"}');
        assert.deepEqual((await runCoach(b, 'member', deps)).body, { success: true, provider: 'gemini', model: 'gemini-test', decision: b.eligibleChoices[1] });
        assert.ok(deps.calls[1][1].includes('嘴') || deps.calls[1][1].includes('corners of the mouth gently spread'));
        assert.ok(deps.calls[1][1].includes('even without an explicit request to advance'));
    }
});

it('resolves only the configured Anthropic secret and distinguishes missing or inaccessible credentials without a spend', async () => {
    let names = [];
    const read = async name => { names.push(name); return 'test-secret'; };
    const defaulted = await resolveAnthropicConfig({}, read);
    assert.equal(defaulted.model, 'claude-haiku-5-5');
    assert.deepEqual(names, ['/vfs-tracker/anthropic-api-key']);
    names = [];
    const env = { ANTHROPIC_API_KEY_PARAM: '/test/coach', ANTHROPIC_MODEL: 'claude-test' };
    const fromSsm = await resolveAnthropicConfig(env, read);
    assert.deepEqual(fromSsm, { apiKey: 'test-secret', model: 'claude-test' });
    assert.deepEqual(names, ['/test/coach']);
    names = [];
    await resolveAnthropicConfig({ ...env, ANTHROPIC_API_KEY: ' local-test ' }, read);
    assert.deepEqual(names, []);
    for (const [name, code] of [['ParameterNotFound', 'provider_unconfigured'],
        ['AccessDeniedException', 'provider_access_denied'], ['ThrottlingException', 'provider_unavailable']]) {
        const b = { ...request(), provider: 'anthropic' };
        const deps = services();
        deps.prepare = () => resolveAnthropicConfig(env, () => { throw Object.assign(new Error('private detail'), { name }); });
        const r = await runCoach(b, 'member', deps);
        assert.deepEqual(r.body, { success: false, error: code });
        assert.deepEqual(deps.calls, [['failure', 'configuration']]);
    }
});

it('uses Messages, validates a real response model and preserves the choice allowlist and provider provenance', async () => {
    const b = { ...request(), provider: 'anthropic' };
    const selected = { action: 'switch', cardId: 'word-contrast' };
    let sent, count = 0;
    const message = { type: 'message', role: 'assistant', model: 'claude-test-20260101',
        stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(selected) }] };
    const deps = {
        reserve: async () => true,
        generate: async prompt => {
            const generated = await generateAnthropicCoach({
                model: 'claude-test', apiKey: 'test-placeholder', prompt,
                fetchImpl: async (url, options) => {
                    count++;
                    sent = { url, options };
                    return { ok: true, json: async () => message };
                }
            });
            return { ...generated, provider: 'anthropic' };
        }
    };
    const r = await runCoach(b, 'private-id', deps);
    assert.equal(sent.url, 'https://api.anthropic.com/v1/messages');
    assert.equal(sent.options.method, 'POST');
    assert.equal(sent.options.headers.authorization, 'Bearer test-placeholder');
    assert.equal(sent.options.headers['anthropic-version'], '2026-10-21');
    assert.equal(sent.options.redirect, 'error');
    assert.ok(!sent.options.body.includes('private-id') && !sent.options.body.includes('test-placeholder'));
    assert.equal(JSON.parse(sent.options.body).messages.length, 1);
    assert.deepEqual(r.body, { success: true, provider: 'anthropic', model: message.model, decision: selected });
    message.content[0].text = '{"action":"transfer","cardId":"transfer-read"}';
    assert.equal((await runCoach(b, 'private-id', deps)).body.error, 'invalid_coach_decision');
    assert.equal((await runCoach({ ...b, provider: 'offline' }, 'private-id', deps)).status, 400);
    assert.equal(count, 2);
    assert.equal((await runCoach(b, 'private-id', services())).body.error, 'provider_unavailable');
});

it('returns typed provider failures without free-text upstream errors, truncated output, or a second vendor', async () => {
    const env = { apiKey: 'test-placeholder', model: 'claude-test', prompt: 'fixed prompt' };
    for (const [status, code] of [[401, 'provider_authentication_failed'], [403, 'provider_access_denied'],
        [404, 'provider_access_denied'], [429, 'provider_rate_limited'], [529, 'provider_unavailable']]) {
        await assert.rejects(generateAnthropicCoach({ ...env, fetchImpl: async () => ({
            ok: false, status, json: async () => { throw Error('must not read private upstream message'); }
        }) }), error => error instanceof CoachProviderError && error.code === code && error.message === code);
    }
    await assert.rejects(generateAnthropicCoach({ ...env, apiKey: '' }), { code: 'provider_unconfigured' });
    const base = { type: 'message', model: 'claude-test', role: 'assistant', stop_reason: 'end_turn',
        content: [{ type: 'text', text: '{}' }] };
    for (const patch of [{ stop_reason: 'max_tokens' }, { role: 'user' }, { model: '' }, { model: 'gemini-test' },
        { content: [{ type: 'tool_use' }] }, { content: [...base.content, ...base.content] }]) {
        await assert.rejects(generateAnthropicCoach({ ...env, fetchImpl: async () => ({
            ok: true, json: async () => ({ ...base, ...patch })
        }) }), { code: 'invalid_coach_decision' });
    }
});
