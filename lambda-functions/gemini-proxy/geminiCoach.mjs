/** @file 直接调用 Google Gemini generateContent；诊断只暴露固定分类。 */
import { CoachProviderError, providerHttpError, validModelId } from './anthropicCoach.mjs';

const gemini4 = new Set(['gemini-4-neon', 'gemini-4-hydrogen']);

/**
 * 将 Google RPC 的确定状态和 ErrorInfo.reason 映射到公开枚举。远端 message、metadata 和请求不外传。
 * @param {number} http HTTP 状态。@param {object} error Google error 对象。
 * @returns {CoachProviderError} 不含原文的错误。
 */
function googleError(http, error) {
    const status = error?.status;
    const reasons = Array.isArray(error?.details) ? error.details.filter(
        item => item?.['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo'
    ).map(item => item.reason) : [];
    // 个别旧端点没有 ErrorInfo，仅对官方固定错误句做精确匹配，永不转发文本。
    const invalidKeyMessage = http === 400 && [
        'API key not valid. Please pass a valid API key.',
        'API key expired. Please renew the API key.',
    ].includes(error?.message);
    if (http === 401 || status === 'UNAUTHENTICATED' || invalidKeyMessage || reasons.some(reason => [
        'API_KEY_INVALID', 'API_KEY_EXPIRED', 'API_KEY_NOT_FOUND', 'CREDENTIALS_MISSING', 'ACCESS_TOKEN_EXPIRED'
    ].includes(reason))) return new CoachProviderError('provider_authentication_failed');
    if (http === 429 || status === 'RESOURCE_EXHAUSTED' || reasons.some(reason => [
        'RATE_LIMIT_EXCEEDED', 'QUOTA_EXCEEDED', 'DAILY_LIMIT_EXCEEDED'
    ].includes(reason))) return new CoachProviderError('provider_rate_limited');
    if (['PERMISSION_DENIED', 'FAILED_PRECONDITION', 'NOT_FOUND'].includes(status) || reasons.some(reason => [
        'SERVICE_DISABLED', 'BILLING_DISABLED', 'API_KEY_SERVICE_BLOCKED', 'API_KEY_IP_ADDRESS_BLOCKED',
        'API_KEY_HTTP_REFERRER_BLOCKED', 'API_KEY_ANDROID_APP_BLOCKED', 'API_KEY_IOS_APP_BLOCKED'
    ].includes(reason))) return new CoachProviderError('provider_access_denied');
    if (http === 408 || http === 504 || status === 'DEADLINE_EXCEEDED') return new CoachProviderError('provider_timeout');
    if (http === 400 || status === 'INVALID_ARGUMENT') return new CoachProviderError('provider_request_rejected');
    return providerHttpError(http);
}

/**
 * 只读取一项完整 STOP 回复中的最终文本。Google 的思考内容永不进入教练选项。
 * @param {object} reply generateContent 成功响应。@param {string} requested 所请求的模型。
 * @returns {object} 实际模型 ID、供应商及待策略模块筛选的文字。
 */
function readDecision(reply, requested) {
    const model = typeof reply?.modelVersion === 'string' ? reply.modelVersion.replace(/^models\//, '') : '';
    if (!validModelId(model) || !model.startsWith('gemini-')) throw new CoachProviderError('invalid_coach_decision');
    if (gemini4.has(requested) && model !== requested && !(model.startsWith(requested)
        && /^-(?:\d{8}|\d{4}-\d{2}-\d{2}|\d{3})$/.test(model.slice(requested.length)))) {
        throw new CoachProviderError('provider_model_mismatch');
    }
    const candidates = reply.candidates;
    const candidate = candidates?.[0];
    if (!Array.isArray(candidates) || candidates.length !== 1 || candidate?.finishReason !== 'STOP'
        || candidate.content?.role !== 'model' || !Array.isArray(candidate.content?.parts)) {
        throw new CoachProviderError('invalid_coach_decision');
    }
    const parts = candidate.content.parts.filter(part => part?.thought !== true);
    if (!parts.length || parts.some(part => typeof part?.text !== 'string')) {
        throw new CoachProviderError('invalid_coach_decision');
    }
    return { text: parts.map(p => p.text).join(''), provider: 'gemini', model };
}

/**
 * 通过第一方官方 REST 接口调用 Gemini。密钥仅放在专用标头；禁止重定向和自动二次请求。
 * @param {object} config 模型、服务器密钥，以及可选 fetchImpl 和取消信号。
 * @param {string} prompt 策略模块构造的有限摘要。@returns {Promise<object>} 清理后的动作文本及真实供应商模型。
 */
export async function generateGemini({ apiKey, model, fetchImpl = globalThis.fetch, signal, clips, feedback = false }, prompt) {
    if (typeof apiKey !== 'string' || !apiKey.trim() || !validModelId(model) || !model.startsWith('gemini-')) {
        throw new CoachProviderError('provider_unconfigured');
    }
    const parts = [{ text: prompt }];
    if (clips) {
        for (const name of ['A', 'B']) {
            parts.push({ text: '片段 ' + name }, { inlineData: { mimeType: 'audio/wav', data: clips[name] } });
        }
    }
    const generationConfig = { responseMimeType: 'application/json', maxOutputTokens: feedback ? 3072 : 1024 };
    // generateContent 的 REST enum 使用大写；其他历史版本不一定支持 thinkingLevel。
    if (gemini4.has(model)) generationConfig.thinkingConfig = { thinkingLevel: feedback ? 'MEDIUM' : 'LOW' };
    const deadline = AbortSignal.timeout(feedback ? 18000 : 10000);
    try {
        const response = await fetchImpl('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent', {
            method: 'POST', redirect: 'error',
            signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
            headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey.trim() },
            body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig }),
        });
        if (!response.ok) {
            let error;
            try { error = (await response.json())?.error; } catch { /* 代理可能没有返回 RPC JSON。 */ }
            throw googleError(response.status, error);
        }
        return readDecision(await response.json(), model);
    } catch (error) {
        if (error instanceof CoachProviderError) throw error;
        if (deadline.aborted || error?.name === 'TimeoutError') throw new CoachProviderError('provider_timeout');
        throw new CoachProviderError('provider_unavailable');
    }
}
