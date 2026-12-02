/** @file 调用 OpenAI 官方 Responses API，仅接收单个完整的助手决策文本。 */
import { CoachProviderError, providerHttpError, validModelId } from './anthropicCoach.mjs';

/**
 * 为一次已校验的练习请求生成候选动作。只传必要文本，禁用响应存储，不启用工具。
 * @param {object} options 含服务端 apiKey、model、策略生成的 prompt、可选 fetchImpl 和取消信号。
 * @returns {Promise<{text:string, model:string}>} OpenAI 返回的真实模型和动作文本。
 */
export async function generateOpenAICoach({ apiKey, model, prompt, fetchImpl = globalThis.fetch, signal, feedback = false }) {
    if (!apiKey?.trim() || !validModelId(model)) throw new CoachProviderError('provider_unconfigured');
    const fields = feedback ? ['observation', 'tryNext', 'check'] : ['action', 'cardId'];
    let reply;
    try {
        const deadline = AbortSignal.timeout(feedback ? 18000 : 10000);
        const response = await fetchImpl('https://api.openai.com/v1/responses', {
            method: 'POST',
            redirect: 'error',
            signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey.trim() },
            body: JSON.stringify({
                model, input: prompt, store: false, max_output_tokens: feedback ? 3072 : 1024,
                reasoning: { effort: feedback ? 'medium' : 'low' },
                text: { format: { type: 'json_schema', name: feedback ? 'practice_feedback' : 'practice_choice', strict: true, schema: {
                    type: 'object', additionalProperties: false, required: fields,
                    properties: Object.fromEntries(fields.map(field => [field, { type: 'string' }])),
                } } },
            }),
        });
        if (!response.ok) throw providerHttpError(response.status);
        reply = await response.json();
    } catch (error) {
        if (error instanceof CoachProviderError) throw error;
        throw new CoachProviderError('provider_unavailable');
    }
    if (reply?.object !== 'response' || reply.status !== 'completed' || reply.error
        || !validModelId(reply.model) || !reply.model.startsWith('gpt-') || !Array.isArray(reply.output)) {
        throw new CoachProviderError('invalid_coach_decision');
    }
    const messages = reply.output.filter(item => item?.type === 'message');
    const msg = messages[0];
    if (messages.length !== 1 || msg.role !== 'assistant' || msg.status !== 'completed'
        || reply.output.some(item => !['reasoning', 'message'].includes(item?.type))
        || !Array.isArray(msg.content) || msg.content.length !== 1 || msg.content[0]?.type !== 'output_text'
        || typeof msg.content[0].text !== 'string') {
        throw new CoachProviderError('invalid_coach_decision');
    }
    return { text: msg.content[0].text, model: reply.model };
}
