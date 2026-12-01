/**
 * @file 为已通过 Cognito 验证的练习请求提供限额与用户明确选择的模型调用。仅持久化计数与到期时间。
 */
import { DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import { CoachProviderError, generateAnthropicCoach, providerHttpError, resolveAnthropicConfig } from './anthropicCoach.mjs';
import { marshall } from '@aws-sdk/util-dynamodb';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { getRateLimitConfig } from './rateLimiter.mjs';
import { runCoach, reserveAllowance } from './practiceCoach.mjs';

const db = new DynamoDBClient({});
const ssm = new SSMClient({});

/** 使用原有用户表、管理员配置的建议窗口与上限，按账号原子预留独立的练习教练调用预算。 */
async function reserve(userId) {
    const { adviceWindowHours, adviceMaxRequests } = await getRateLimitConfig();
    return reserveAllowance(async ({ update, condition, values, names }) => {
        const command = new UpdateItemCommand({
            TableName: process.env.USERS_TABLE || 'VoiceFemUsers',
            Key: marshall({ userId }),
            UpdateExpression: update,
            ConditionExpression: condition,
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: marshall(values),
        });
        await db.send(command);
    }, Date.now(), adviceWindowHours * 3600_000, adviceMaxRequests);
}

/** @param {string} provider 经校验的供应商。@returns {Promise<object>} 此次调用的模型与服务器凭证。 */
async function providerConfig(provider) {
    if (provider === 'anthropic') return resolveAnthropicConfig(process.env, readSecret);
    if (!process.env.GEMINI_API_KEY?.trim()) throw new CoachProviderError('provider_unconfigured');
    return { apiKey: process.env.GEMINI_API_KEY.trim(), model: 'gemini-flash-latest' };
}

/** @param {string} name 已配置的密钥参数名。@returns {Promise<string|undefined>} 解密后的服务器密钥。 */
async function readSecret(name) {
    const result = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
    return result.Parameter?.Value;
}

/**
 * 通过原有 Gemini SDK 生成教练选择。
 * @param {object} config 服务端模型和凭证。
 * @param {string} prompt 白名单提示词。
 * @returns {Promise<object>} 文本及由服务端确认的供应商与模型。
 */
export async function generateGemini(config, prompt) {
    const client = new GoogleGenerativeAI(config.apiKey);
    const model = client.getGenerativeModel({
        model: config.model,
        generationConfig: { responseMimeType: 'application/json', temperature: 0, maxOutputTokens: 256 },
    });
    try {
        const result = await model.generateContent(prompt, { timeout: 10000 });
        return { text: result.response.text(), provider: 'gemini', model: result.response.modelVersion || config.model };
    } catch (error) {
        throw providerHttpError(error.status);
    }
}

/**
 * 处理已认证的练习请求；旧客户端省略 provider 时仍使用 Gemini。
 * @param {object} body 用户明确选择的供应商和有限练习摘要。
 * @param {string} userId API Gateway 验证的用户 ID。
 * @param {object} logger 仅记录失败阶段的结构化日志。
 * @returns {Promise<object>} 状态、动作及实际服务方，失败时仅有固定错误码。
 */
export async function practiceCoachResponse(body, userId, logger) {
    const provider = body.provider ?? 'gemini';
    let config;
    return runCoach(body, userId, {
        prepare: async () => { config = await providerConfig(provider); },
        reserve,
        generate: async prompt => {
            if (provider === 'gemini') return generateGemini(config, prompt);
            const generated = await generateAnthropicCoach({ ...config, prompt });
            return { ...generated, provider: 'anthropic' };
        },
        onFailure: stage => logger.warn('practice_coach_unavailable', { stage }),
    });
}
