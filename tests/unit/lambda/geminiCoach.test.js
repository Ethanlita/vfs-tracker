/** @file 验证 Google 教练的 REST 请求、受限输出和安全错误分类。 */
import assert from 'node:assert/strict';
import { it } from 'vitest';
import { generateGemini } from '../../../lambda-functions/gemini-proxy/geminiCoach.mjs';

function reply(model, parts = [{ text: '{"action":"redo","cardId":"anchor-ab"}' }]) {
    return { modelVersion: model, candidates: [{ finishReason: 'STOP', content: { role: 'model', parts } }] };
}

it('uses the official POST and header-only credential; all Google aliases keep their own request model', async () => {
    for (const model of ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-flash-latest']) {
        let sent;
        const actual = model === 'gemini-flash-latest' ? 'gemini-3-flash' : model + '-001';
        const out = await generateGemini({ apiKey: 'fixture-only', model,
            fetchImpl: async (url, opts) => { sent = { url, opts, body: JSON.parse(opts.body) };
                return { ok: true, json: async () => reply('models/' + actual, [{ thought: true, text: 'private' }, { text: '{}' }]) };
            } }, 'bounded prompt');
        assert.equal(sent.url, 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent');
        assert.equal(sent.opts.method, 'POST');
        assert.equal(sent.opts.redirect, 'error');
        assert.equal(sent.opts.headers['x-goog-api-key'], 'fixture-only');
        assert.ok(!sent.url.includes('fixture-only') && !sent.opts.body.includes('fixture-only'));
        assert.deepEqual(sent.body.contents, [{ role: 'user', parts: [{ text: 'bounded prompt' }] }]);
        assert.equal(sent.body.generationConfig.thinkingConfig?.thinkingLevel, model === 'gemini-flash-latest' ? undefined : 'LOW');
        assert.deepEqual(out, { provider: 'gemini', model: actual, text: '{}' });
    }
});

it('maps Google RPC reasons to fixed errors without returning private detail or calling a second endpoint', async () => {
    const cases = [
        [400, 'INVALID_ARGUMENT', 'API_KEY_INVALID', 'provider_authentication_failed'],
        [400, 'INVALID_ARGUMENT', 'API_KEY_EXPIRED', 'provider_authentication_failed'],
        [400, 'INVALID_ARGUMENT', '', 'provider_request_rejected'],
        [400, 'FAILED_PRECONDITION', '', 'provider_access_denied'],
        [403, 'PERMISSION_DENIED', 'API_KEY_SERVICE_BLOCKED', 'provider_access_denied'],
        [403, 'PERMISSION_DENIED', 'RATE_LIMIT_EXCEEDED', 'provider_rate_limited'],
        [404, 'NOT_FOUND', '', 'provider_access_denied'],
        [429, 'RESOURCE_EXHAUSTED', '', 'provider_rate_limited'],
        [504, 'DEADLINE_EXCEEDED', '', 'provider_timeout'],
        [503, 'UNAVAILABLE', '', 'provider_unavailable'],
    ];
    let calls = 0;
    for (const [http, status, reason, code] of cases) {
        const fetchImpl = async () => { calls++;
            return { ok: false, status: http, json: async () => ({ error: { status,
                message: 'arbitrary upstream private text', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                    reason, metadata: { value: 'secret-placeholder' } }] } }) }; };
        await assert.rejects(generateGemini({ apiKey: 'test-key', model: 'gemini-4-hydrogen', fetchImpl }, 'bounded'),
            e => e.code === code && e.message === code && !JSON.stringify(e).includes('private'));
    }
    assert.equal(calls, cases.length);
    await assert.rejects(generateGemini({ apiKey: 'fixture', model: 'gemini-4-hydrogen',
        fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({
            error: { status: 'INVALID_ARGUMENT', message: 'API key not valid. Please pass a valid API key.' }
        }) })
    }, 'bounded'), { code: 'provider_authentication_failed' });
});

it('rejects incomplete output or a different Google tier; timeouts and network failures stay distinct', async () => {
    const cfg = { apiKey: 'fixture', model: 'gemini-4-hydrogen' };
    for (const [body, code] of [
        [reply('gemini-4-neon'), 'provider_model_mismatch'],
        [reply(cfg.model, [{ thought: true, text: 'internal' }]), 'invalid_coach_decision'],
        [{ ...reply(cfg.model), candidates: [{ finishReason: 'MAX_TOKENS' }] }, 'invalid_coach_decision'],
    ]) {
        await assert.rejects(generateGemini({ ...cfg, fetchImpl: async () => ({ ok: true, json: async () => body }) }, 'prompt'), { code });
    }
    for (const [name, code] of [['TimeoutError', 'provider_timeout'], ['TypeError', 'provider_unavailable']]) {
        await assert.rejects(generateGemini({ ...cfg, fetchImpl: async () => {
            throw Object.assign(new Error('private transport details'), { name });
        } }, 'prompt'), { code });
    }
});
