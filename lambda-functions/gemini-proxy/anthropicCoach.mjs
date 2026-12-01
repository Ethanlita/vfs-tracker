/** @file 使用 Anthropic 官方 Messages API 生成受限练习决策，不依赖 AWS 或第三方 SDK。 */
const FAILURE_STATUS = Object.freeze({
    provider_unconfigured: 503,
    provider_authentication_failed: 503,
    provider_access_denied: 503,
    provider_rate_limited: 429,
    provider_unavailable: 502,
    invalid_coach_decision: 422,
});

/** 仅向客户端暴露固定错误码；不包含远端响应、凭证、提示词或供应商异常详情。 */
export class CoachProviderError extends Error {
    /** @param {string} code 可传输的固定错误码。 */
    constructor(code) {
        const known = Object.hasOwn(FAILURE_STATUS, code) ? code : 'provider_unavailable';
        super(known);
        this.name = 'CoachProviderError';
        this.code = known;
        this.status = FAILURE_STATUS[known];
    }
}

/** @param {number} status 供应商 HTTP 状态。@returns {CoachProviderError} 已清理的错误。 */
export function providerHttpError(status) {
    if (status === 401) return new CoachProviderError('provider_authentication_failed');
    if (status === 403 || status === 404) return new CoachProviderError('provider_access_denied');
    if (status === 429) return new CoachProviderError('provider_rate_limited');
    return new CoachProviderError('provider_unavailable');
}

/** @param {unknown} model 模型标识。@returns {boolean} 是否为可对用户显示的有限标识。 */
export function validModelId(model) {
    return typeof model === 'string' && /^[a-z0-9][a-z0-9._-]{0,95}$/i.test(model);
}

/**
 * 读取服务端 Anthropic 设置，先检查模型，再按需读取唯一配置的 SSM 参数。
 * @param {object} env 环境变量，也可使用本地进程持有的 API 密钥。
 * @param {Function} readSecret 根据参数名解密，错误以固定码返回。
 * @returns {Promise<{apiKey:string,model:string}>} 本次调用的配置，禁止记录或传回浏览器。
 */
export async function resolveAnthropicConfig(env, readSecret) {
    const model = env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
    if (!validModelId(model)) throw new CoachProviderError('provider_unconfigured');
    let apiKey = env.ANTHROPIC_API_KEY?.trim();
    if (!apiKey && readSecret) {
        try {
            apiKey = (await readSecret(env.ANTHROPIC_API_KEY_PARAM || '/vfs-tracker/anthropic-api-key'))?.trim();
        } catch (error) {
            if (error.name === 'ParameterNotFound') throw new CoachProviderError('provider_unconfigured');
            if (['AccessDeniedException', 'AccessDenied', 'InvalidKeyId'].includes(error.name)) {
                throw new CoachProviderError('provider_access_denied');
            }
            throw new CoachProviderError('provider_unavailable');
        }
    }
    if (!apiKey) throw new CoachProviderError('provider_unconfigured');
    return { apiKey, model };
}

/**
 * 用服务端凭据直接请求 Anthropic，仅消费完整的助手文本消息。调用方负责校验生成的动作。
 * @param {object} options 包含 apiKey、model、已由策略模块构造的 prompt，以及可选 fetchImpl 和 signal。
 * @returns {Promise<{text:string,model:string}>} 供应商实际返回的文本及模型 ID。
 */
export async function generateAnthropicCoach({ apiKey, model, prompt, fetchImpl = globalThis.fetch, signal }) {
    if (typeof apiKey !== 'string' || !apiKey.trim() || !validModelId(model)) {
        throw new CoachProviderError('provider_unconfigured');
    }
    let reply;
    try {
        const deadline = AbortSignal.timeout(10000);
        const response = await fetchImpl('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            redirect: 'error',
            signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
            headers: {
                'content-type': 'application/json',
                'anthropic-version': '2026-10-21',
                authorization: 'Bearer ' + apiKey.trim(),
            },
            body: JSON.stringify({ model, max_tokens: 256, messages: [{ role: 'user', content: prompt }] }),
        });
        if (!response.ok) throw providerHttpError(response.status);
        reply = await response.json();
    } catch (error) {
        if (error instanceof CoachProviderError) throw error;
        throw new CoachProviderError('provider_unavailable');
    }
    if (reply?.type !== 'message' || reply.role !== 'assistant' || reply.stop_reason !== 'end_turn'
        || !validModelId(reply.model) || !reply.model.startsWith('claude-') || !Array.isArray(reply.content)) {
        throw new CoachProviderError('invalid_coach_decision');
    }
    // 部分模型会附带 thinking 块，只接收唯一的最终文本；不透传思考过程或工具调用。
    const finalText = reply.content.filter(block => block?.type === 'text');
    if (finalText.length !== 1 || typeof finalText[0].text !== 'string'
        || reply.content.some(block => !['text', 'thinking', 'redacted_thinking'].includes(block?.type))) {
        throw new CoachProviderError('invalid_coach_decision');
    }
    return { text: finalText[0].text, model: reply.model };
}
