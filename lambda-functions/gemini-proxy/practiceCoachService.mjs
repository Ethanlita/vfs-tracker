/**
 * @file 为已通过 Cognito 验证的练习请求提供限额与 Gemini 调用。仅持久化计数与到期时间。
 */
import { DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { getRateLimitConfig } from './rateLimiter.mjs';
import { runCoach, reserveAllowance } from './practiceCoach.mjs';

const db = new DynamoDBClient({});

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

/** 以固定模型和 JSON 模式发送通过白名单的枚举摘要，返回模型的原始短 JSON 供服务端复核。 */
async function generate(apiKey, prompt) {
    const client = new GoogleGenerativeAI(apiKey);
    const model = client.getGenerativeModel({
        model: 'gemini-flash-latest',
        generationConfig: { responseMimeType: 'application/json', temperature: 0, maxOutputTokens: 256 },
    });
    const result = await model.generateContent(prompt, { timeout: 10000 });
    return result.response.text();
}

/**
 * 处理练习教练的受限请求。调用方提供经 API Gateway 验证的用户 ID、服务端密钥和结构化日志。
 * @returns {Promise<{status:number,body:object}>} 短决策或客户端可回退的状态；不返回模型自由文本。
 */
export async function practiceCoachResponse(body, userId, apiKey, logger) {
    return runCoach(body, userId, {
        reserve, generate: prompt => generate(apiKey, prompt),
        onFailure: stage => logger.warn('practice_coach_unavailable', { stage }),
    });
}
