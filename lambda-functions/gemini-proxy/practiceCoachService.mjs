/** @file 为已认证的练习请求读取所选模型、按滚动点数预留与结算，并只调用该供应商。 */
import { randomUUID } from 'node:crypto';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { CoachProviderError, generateAnthropicCoach, providerHttpError, resolveProviderConfig } from './anthropicCoach.mjs';
import { generateOpenAICoach } from './openAICoach.mjs';
import { runCoach } from './practiceCoach.mjs';
import { resolvePracticeModel } from './practiceModels.mjs';
import { reservePracticeCoachPoints, commitPracticeCoachPoints, releasePracticeCoachPoints } from './practiceCoachQuota.mjs';
import { readPracticeCoachSettings } from './practiceCoachSettings.mjs';

const ssm = new SSMClient({});
const PROVIDERS = Object.freeze({
    anthropic: { key: 'ANTHROPIC_API_KEY', param: 'ANTHROPIC_API_KEY_PARAM', path: '/vfs-tracker/anthropic-api-key', entry: 'claude-haiku' },
    gemini: { key: 'GEMINI_API_KEY', param: 'GEMINI_API_KEY_PARAM', path: '/vfs-tracker/gemini-api-key', entry: 'gemini-4-hydrogen' },
    openai: { key: 'OPENAI_API_KEY', param: 'OPENAI_API_KEY_PARAM', path: '/vfs-tracker/openai-api-key', entry: 'gpt-6-luna' },
});

/** @param {string} name 已配置的服务端参数名。@returns {Promise<string|undefined>} 解密后的凭据。 */
async function readSecret(name) {
    const result = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
    return result.Parameter?.Value;
}

/** @param {object} selected 已由目录验证的型号。@returns {Promise<object>} 服务器凭证与上游模型名。 */
function providerConfig(selected) {
    const config = PROVIDERS[selected.provider];
    return resolveProviderConfig({
        model: selected.modelId, apiKey: process.env[config.key],
        parameterName: process.env[config.param] || config.path,
    }, readSecret);
}

/**
 * 分别检查每个服务端凭证是否可读取，不发出模型请求、不向客户端展示凭据。
 * @returns {Promise<object>} 键为供应商的可配置性布尔值；具体账户的模型权限在调用时判明。
 */
export async function getPracticeProviderAvailability() {
    const keys = Object.keys(PROVIDERS);
    const states = await Promise.allSettled(keys.map(key => providerConfig(resolvePracticeModel(PROVIDERS[key].entry))));
    return Object.fromEntries(keys.map((key, index) => [key, states[index].status === 'fulfilled']));
}

/**
 * 保留既有的 Gemini 评测及教练接口，使用调用方指定的服务器模型。
 * @param {object} config 服务端模型和凭证。@param {string} prompt 由策略生成的文本。
 * @returns {Promise<object>} 完整动作文本及供应商确认的实际模型版本。
 */
export async function generateGemini(config, prompt) {
    const client = new GoogleGenerativeAI(config.apiKey);
    const generationConfig = { responseMimeType: 'application/json', maxOutputTokens: 512 };
    if (config.model === 'gemini-4-neon' || config.model === 'gemini-4-hydrogen') {
        generationConfig.thinkingConfig = { thinkingLevel: 'LOW' };
    }
    const model = client.getGenerativeModel({ model: config.model, generationConfig });
    try {
        const { response } = await model.generateContent(prompt, { timeout: 10000 });
        if (!response.modelVersion || response.candidates?.[0]?.finishReason !== 'STOP') {
            throw new CoachProviderError('invalid_coach_decision');
        }
        return { text: response.text(), provider: 'gemini', model: response.modelVersion };
    } catch (error) {
        if (error instanceof CoachProviderError) throw error;
        throw providerHttpError(error.status);
    }
}

/** @param {object} selected 已确定的产品。@param {object} config 密钥与模型。@param {string} prompt 有限摘要。 */
async function generate(selected, config, prompt) {
    if (selected.provider === 'gemini') return generateGemini(config, prompt);
    const adapter = selected.provider === 'openai' ? generateOpenAICoach : generateAnthropicCoach;
    return { ...await adapter({ ...config, prompt }), provider: selected.provider };
}

/**
 * 处理已认证请求。按管理端与目录共同确定的倍率收费，不采用来自浏览器的报价扣费。
 * @param {object} body 请求。@param {string} userId 已认证用户。@param {object} logger 仅记录阶段的日志。
 * @param {string} gatewayRequestId 旧版未提供请求 ID 时使用的网关请求标识。
 * @returns {Promise<object>} 客户端可使用的状态、决定及额度，不返回预留令牌。
 */
export async function practiceCoachResponse(body, userId, logger, gatewayRequestId) {
    const requestId = body.requestId ?? gatewayRequestId ?? randomUUID();
    let config, quoted, options;
    const settle = (receipt, change) => change({ userId, requestId, reservationToken: receipt.reservationToken }, options);
    return runCoach(body, userId, {
        prepare: async selected => {
            const settings = await readPracticeCoachSettings();
            if (settings.disabledModels.includes(selected.id)) throw new CoachProviderError('model_disabled');
            quoted = resolvePracticeModel(selected.id, settings.modelMultipliers);
            if (body.expectedPoints !== undefined && body.expectedPoints !== quoted.multiplier) {
                throw new CoachProviderError('coach_price_changed');
            }
            options = { limit: settings.dailyPoints };
            config = await providerConfig(quoted);
        },
        reserve: () => reservePracticeCoachPoints({ userId, requestId, modelId: quoted.id, cost: quoted.multiplier }, options),
        commit: receipt => settle(receipt, commitPracticeCoachPoints),
        release: receipt => settle(receipt, releasePracticeCoachPoints),
        generate: (prompt, selected) => generate(selected, config, prompt),
        onFailure: stage => logger.warn('practice_coach_unavailable', { stage }),
    });
}
