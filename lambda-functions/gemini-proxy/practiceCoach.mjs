/** @file 练习教练动作白名单、状态校验和模型调用边界。此模块不依赖云服务，可离线测试。 */
import { CoachProviderError, validModelId } from './anthropicCoach.mjs';

const CARDS = Object.freeze({
    'anchor-ab': 'Compare two takes of the original Mandarin sentence 我把地图递给你, with a focus on 递.',
    'word-contrast': 'At a comfortable effort, move from a light hum to 咪, then into 递给你.',
    'phrase-focus': 'Try 衣 from 衣服 with the corners of the mouth gently spread, then return to the original sentence.',
    'transfer-read': 'Read the unfamiliar sentence 把地址发给我吧, with a focus on 地.',
    'transfer-free': 'Make a short natural spoken request without a script.',
});
const ACTIONS = ['choose', 'switch', 'redo', 'advance', 'transfer', 'pause'];
const STATES = {
    quality: ['ok', 'insufficient', 'unknown'],
    effort: ['easy', 'some', 'high', 'pain', 'unknown'],
    preference: ['A', 'B', 'same', 'unsure'],
    goalFit: ['closer', 'same', 'farther', 'unsure'],
    intent: ['continue', 'switch', 'repeat', 'advance', 'pause'],
};
const summaryKeys = ['currentCardId', 'completedRounds', ...Object.keys(STATES)];

/** 检查 JSON 对象严格包含给定键，禁止携带音频、任意文本或其他用户资料。 */
function hasKeys(value, keys) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

/** 核对服务端卡片库，并限定重做、换卡、迁移和暂停动作的目标。 */
function allowedChoice(choice, currentCard) {
    if (!hasKeys(choice, ['action', 'cardId']) || !ACTIONS.includes(choice.action)) return false;
    const { action, cardId } = choice;
    if (action === 'pause') return cardId === 'rest';
    if (typeof cardId !== 'string' || !Object.hasOwn(CARDS, cardId)) return false;
    if (action === 'redo') return cardId === currentCard;
    if (action === 'switch') return cardId !== currentCard;
    if (action === 'advance') return cardId === 'phrase-focus' || cardId === 'transfer-read';
    if (action === 'transfer') return cardId === 'transfer-read' || cardId === 'transfer-free';
    return true;
}

/** 仅接收同一材料中已圈定目标的 A/B 汇总。半音差四舍五入至 0.5，缺失值保留为空。 */
function validEvidence(value) {
    return hasKeys(value, ['targetId', 'clips', 'pitchDirection', 'deltaSt'])
        && value.targetId === 'di4' && Array.isArray(value.clips) && value.clips.length === 2
        && value.clips[0] === 'A' && value.clips[1] === 'B'
        && ['higher', 'lower', 'similar', 'uncalibrated', 'unknown'].includes(value.pitchDirection)
        && (value.deltaSt === null || (Number.isFinite(value.deltaSt)
            && Math.abs(value.deltaSt) <= 12 && Number.isInteger(value.deltaSt * 2)));
}

/** 校验完整输入；只允许有限枚举、0–99 整数和无重复候选对。 */
function validRequest(body) {
    const fields = ['mode', 'trigger', 'summary', 'eligibleChoices'];
    if (body && Object.hasOwn(body, 'provider')) {
        if (!['anthropic', 'gemini'].includes(body.provider)) return false;
        fields.push('provider');
    }
    if (!hasKeys(body, fields) || body.mode !== 'practice_coach'
        || !['stuck', 'round-complete'].includes(body.trigger)) return false;
    const { summary, eligibleChoices } = body;
    const withEvidence = summary != null && Object.hasOwn(summary, 'evidence');
    if (!hasKeys(summary, withEvidence ? [...summaryKeys, 'evidence'] : summaryKeys) || typeof summary.currentCardId !== 'string'
        || !Object.hasOwn(CARDS, summary.currentCardId) || !Number.isInteger(summary.completedRounds)
        || summary.completedRounds < 0 || summary.completedRounds > 99) return false;
    if (Object.entries(STATES).some(([key, values]) => !values.includes(summary[key]))) return false;
    if (withEvidence && (summary.quality !== 'ok' || !validEvidence(summary.evidence))) return false;
    if (!Array.isArray(eligibleChoices) || eligibleChoices.length < 1 || eligibleChoices.length > 16) return false;
    if (!eligibleChoices.every(choice => allowedChoice(choice, summary.currentCardId))) return false;
    return new Set(eligibleChoices.map(choice => choice.action + ':' + choice.cardId)).size === eligibleChoices.length;
}

/** 服务器统一生成提示词。仅转发受限状态及候选对；不使用通用建议的病理或性别知识库。 */
function coachPrompt(body) {
    return [
        'Select exactly one provided next practice choice. Return ONLY JSON with action and cardId.',
        'Respect the requested intent and the participant\'s preference; do not infer diagnosis or gender.',
        'If the participant is stuck, consider a different or easier task. Respect an explicit request to redo or switch.',
        'With a clear A/B preference, closer goal fit, comfortable effort and usable quality, you may suggest the offered transfer-read directly, even without an explicit request to advance.',
        'Optional evidence describes only the same marked syllable within the current A/B pair. Do not compare across materials or infer anatomy from pitch.',
        'Card meanings: ' + JSON.stringify(CARDS) + '; rest means end the current block.',
        'Trigger: ' + body.trigger,
        'State: ' + JSON.stringify(body.summary),
        'Eligible choices: ' + JSON.stringify(body.eligibleChoices),
    ].join('\n');
}

/** 生成标准失败结果；客户端根据错误使用审核过的本地引导，不展示模型自由内容。 */
function failure(status, error) {
    return { status, body: { success: false, error } };
}

/**
 * 处理一次可选的练习指导决策。验证身份及请求、排除仅可本地处置的场景后再尝试模型。
 * @param {object} body 严格白名单的状态摘要与可行动作。
 * @param {string} userId Cognito authorizer 的身份；不传给模型。
 * @param {object} services 配额、文本生成及不含内容的诊断回调。
 * @returns {Promise<object>} HTTP 状态及已校验的结构化结果。
 */
export async function runCoach(body, userId, { prepare, reserve, generate, onFailure = () => {} }) {
    if (!userId) return failure(401, 'authentication_required');
    if (!validRequest(body)) return failure(400, 'invalid_coach_request');
    const { summary, eligibleChoices } = body;
    if (summary.effort === 'pain' || summary.effort === 'high'
        || summary.intent === 'pause' || summary.quality === 'insufficient') {
        return failure(422, 'local_guidance_required');
    }
    // 唯一的可用动作交回本地，不将规则结果标成模型决策。
    if (eligibleChoices.length === 1) return failure(422, 'local_guidance_required');
    if (prepare) {
        try {
            await prepare();
        } catch (error) {
            onFailure('configuration');
            return error instanceof CoachProviderError ? failure(error.status, error.code) : failure(502, 'provider_unavailable');
        }
    }
    try {
        if (!await reserve(userId)) return failure(429, 'coach_quota_reached');
    } catch {
        onFailure('quota');
        return failure(503, 'coach_unavailable');
    }
    let generated;
    try {
        generated = await generate(coachPrompt(body));
    } catch (error) {
        onFailure('model');
        return error instanceof CoachProviderError ? failure(error.status, error.code) : failure(502, 'provider_unavailable');
    }
    if (generated?.provider !== (body.provider ?? 'gemini') || !validModelId(generated?.model)) {
        onFailure('provider');
        return failure(502, 'provider_unavailable');
    }
    const { text: raw, provider, model } = generated;
    let choice;
    try {
        if (typeof raw === 'string' && raw.length <= 512) choice = JSON.parse(raw);
    } catch {
        // 无效 JSON 走下方与未审核模型输出相同的回退分支。
    }
    const matched = allowedChoice(choice, summary.currentCardId)
        && eligibleChoices.find(item => item.action === choice.action && item.cardId === choice.cardId);
    if (!matched) {
        onFailure('decision');
        return failure(422, 'invalid_coach_decision');
    }
    return { status: 200, body: { success: true, provider, model, decision: { action: matched.action, cardId: matched.cardId } } };
}

/**
 * 在服务端时间窗口内原子占用一个调用名额。新窗口只允许一次重置，并发初始化的其他请求再次尝试增加计数。
 * @param {Function} update 条件写入适配器；拒绝条件以 DynamoDB 的条件失败异常表示。
 * @param {number} now 当前 Unix 毫秒时间。
 * @param {number} windowMs 单个限额窗口的毫秒长度。
 * @param {number} limit 每个窗口可用次数。
 * @returns {Promise<boolean>} 是否预留成功。预算仅在合法请求真正尝试模型前消耗。
 */
export async function reserveAllowance(update, now, windowMs, limit) {
    const names = { '#user': 'userId', '#end': 'practiceCoachQuotaUntil', '#count': 'practiceCoachQuotaCount' };
    const increment = {
        update: 'ADD #count :one',
        condition: 'attribute_exists(#user) AND #end > :now AND #count < :limit',
        names, values: { ':one': 1, ':now': now, ':limit': limit },
    };
    const reset = {
        update: 'SET #end = :end, #count = :one',
        condition: 'attribute_exists(#user) AND (attribute_not_exists(#end) OR #end <= :now)',
        names, values: { ':end': now + windowMs, ':one': 1, ':now': now },
    };
    for (const change of [increment, reset, increment]) {
        try {
            await update(change);
            return true;
        } catch (error) {
            if (error.name !== 'ConditionalCheckFailedException') throw error;
        }
    }
    return false;
}
