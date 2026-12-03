/** @file 为已认证的练习请求读取所选模型、按滚动点数预留与结算，并只调用该供应商。 */
import { randomUUID } from 'node:crypto';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { generateGemini } from './geminiCoach.mjs';
export { generateGemini } from './geminiCoach.mjs';
import { CoachProviderError, generateAnthropicCoach, resolveProviderConfig } from './anthropicCoach.mjs';
import { generateOpenAICoach } from './openAICoach.mjs';
import { runCoach } from './practiceCoach.mjs';
import { generatePracticeFeedback, runPracticeFeedback } from './practiceFeedback.mjs';
import { resolvePracticeModel } from './practiceModels.mjs';
import { reservePracticeCoachPoints, commitPracticeCoachPoints, releasePracticeCoachPoints } from './practiceCoachQuota.mjs';
import { readPracticeCoachSettings } from './practiceCoachSettings.mjs';

const ssm = new SSMClient({});
const secretsManager = new SecretsManagerClient({});
const currentSecrets = new Map();
const refreshMs = 60_000;

/**
 * 读取指定生产密钥的 AWSCURRENT 字符串；每个 Lambda 实例最多复用一分钟。
 * @param {string} name 由部署模板设置的供应商密钥名。
 * @param {boolean} fresh 部署验收时强制读取当前版本。
 * @returns {Promise<string|undefined>} 只供本次服务端请求使用的凭据。
 */
async function readCurrentSecret(name, fresh = false) {
    const cached = currentSecrets.get(name);
    if (!fresh && cached && Date.now() < cached.expiresAt) return cached.value;
    const result = await secretsManager.send(new GetSecretValueCommand({ SecretId: name, VersionStage: 'AWSCURRENT' }));
    const value = result.SecretString?.trim();
    if (value) currentSecrets.set(name, { value, expiresAt: Date.now() + refreshMs });
    return value;
}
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

/** @param {object} selected 已由目录验证的型号。@param {boolean} fresh 强制读取当前版本。@returns {Promise<object>} 服务器凭证与上游模型名。 */
export function providerConfig(selected, fresh = false) {
    const config = PROVIDERS[selected.provider];
    const secretId = process.env[config.key + '_SECRET_ID'];
    if (secretId) return resolveProviderConfig({ model: selected.modelId, parameterName: secretId }, name => readCurrentSecret(name, fresh));
    return resolveProviderConfig({
        model: selected.modelId, apiKey: process.env[config.key],
        parameterName: process.env[config.param] || config.path,
    }, readSecret);
}

/**
 * 分别检查每个服务端凭证是否可读取，不发出模型请求、不向客户端展示凭据。
 * @returns {Promise<object>} 每个供应商返回 true 或配置检查错误码。具体模型权限在调用时判明。
 */
export async function getPracticeProviderAvailability(resolveConfig = providerConfig) {
    const entries = await Promise.all(Object.entries(PROVIDERS).map(async ([provider, config]) => {
        try {
            await resolveConfig(resolvePracticeModel(config.entry));
            return [provider, true];
        } catch (error) {
            const code = error instanceof CoachProviderError ? error.code : 'provider_unavailable';
            return [provider, code];
        }
    }));
    return Object.fromEntries(entries);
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
    const feedback = body.mode === 'practice_feedback';
    const run = feedback ? runPracticeFeedback : runCoach;
    return run(body, userId, {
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
        generate: (prompt, selected, clips) => feedback
            ? generatePracticeFeedback({ ...config, provider: selected.provider, prompt, clips })
            : generate(selected, config, prompt),
        onFailure: stage => logger.warn('practice_coach_unavailable', { stage }),
    });
}
