/** @file 使用 Anthropic 官方 Messages API 生成受限练习决策，不依赖 AWS 或第三方 SDK。 */
const FAILURE_STATUS = Object.freeze({
    provider_unconfigured: 503,
    provider_authentication_failed: 503,
    provider_access_denied: 503,
    provider_rate_limited: 429,
    provider_unavailable: 502,
    provider_request_rejected: 502,
    provider_model_mismatch: 502,
    provider_timeout: 504,
    invalid_coach_decision: 422,
    invalid_feedback_result: 422,
    coach_price_changed: 409,
    model_disabled: 409,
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
 * 解析单次选模的服务端凭证，从当前部署指定的来源读取本供应商的凭据。
 * @param {object} settings 模型、可选进程密钥及服务端凭据标识。
 * @param {Function} readSecret 根据参数名读取配置的凭据。
 * @returns {Promise<{apiKey:string,model:string}>} 仅留在服务端的凭据与模型。
 */
export async function resolveProviderConfig({ model, apiKey: rawKey, parameterName }, readSecret) {
    if (!validModelId(model)) throw new CoachProviderError('provider_unconfigured');
    let apiKey = rawKey?.trim();
    if (!apiKey && parameterName && readSecret) {
        try {
            apiKey = (await readSecret(parameterName))?.trim();
        } catch (error) {
            if (['ParameterNotFound', 'ResourceNotFoundException'].includes(error.name)) throw new CoachProviderError('provider_unconfigured');
            if (['AccessDeniedException', 'AccessDenied', 'InvalidKeyId', 'DecryptionFailure'].includes(error.name)) {
                throw new CoachProviderError('provider_access_denied');
            }
            throw new CoachProviderError('provider_unavailable');
        }
    }
    if (!apiKey) throw new CoachProviderError('provider_unconfigured');
    return { apiKey, model };
}

/**
 * 从旧版预览环境读取 Anthropic 配置。显式提供 model 时优先采用服务端目录的选择。
 * @param {object} env 服务端环境。@param {Function} readSecret 可选的 SSM 读取器。
 * @param {string} model 供预览或已解析目录使用的真实模型 ID。@returns {Promise<object>} 模型及密钥。
 */
export async function resolveAnthropicConfig(env, readSecret, model = env.ANTHROPIC_MODEL || 'claude-haiku-5-5') {
    return resolveProviderConfig({
        model, apiKey: env.ANTHROPIC_API_KEY,
        parameterName: env.ANTHROPIC_API_KEY_PARAM || '/vfs-tracker/anthropic-api-key',
    }, readSecret);
}

/**
 * 用服务端凭据直接请求 Anthropic，仅消费完整的助手文本消息。调用方负责校验生成的动作。
 * @param {object} options 包含 apiKey、model、已由策略模块构造的 prompt，以及可选 fetchImpl 和 signal。
 * @returns {Promise<{text:string,model:string}>} 供应商实际返回的文本及模型 ID。
 */
export async function generateAnthropicCoach({ apiKey, model, prompt, fetchImpl = globalThis.fetch, signal, feedback = false }) {
    if (typeof apiKey !== 'string' || !apiKey.trim() || !validModelId(model)) {
        throw new CoachProviderError('provider_unconfigured');
    }
    let reply;
    try {
        const deadline = AbortSignal.timeout(feedback ? 18000 : 10000);
        const response = await fetchImpl('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            redirect: 'error',
            signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
            headers: {
                'content-type': 'application/json',
                'anthropic-version': '2026-10-21',
                authorization: 'Bearer ' + apiKey.trim(),
            },
            body: JSON.stringify({
                model, max_tokens: feedback ? 3072 : 1024, messages: [{ role: 'user', content: prompt }],
                ...(/^claude-(?:haiku|sonnet|opus)-5-5(?:-\d{8})?$/.test(model) && {
                    thinking: { type: 'adaptive' }, output_config: { effort: feedback ? 'medium' : 'low' },
                }),
            }),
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
