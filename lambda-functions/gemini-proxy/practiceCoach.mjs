/** @file 练习教练动作白名单、状态校验和模型调用边界。此模块不依赖云服务，可离线测试。 */
import { CoachProviderError, validModelId } from './anthropicCoach.mjs';
import { resolvePracticeModel } from './practiceModels.mjs';

const DEFAULT_MODEL = Object.freeze({
    anthropic: 'claude-haiku', gemini: 'gemini-4-hydrogen', openai: 'gpt-6-luna',
});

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
    if (!body || typeof body.provider !== 'string' || !Object.hasOwn(DEFAULT_MODEL, body.provider)) return false;
    const fields = ['mode', 'trigger', 'summary', 'eligibleChoices', 'provider'];
    for (const key of ['modelId', 'requestId', 'expectedPoints']) {
        if (Object.hasOwn(body, key)) fields.push(key);
    }
    if (Object.hasOwn(body, 'modelId') && (typeof body.modelId !== 'string'
        || resolvePracticeModel(body.modelId)?.provider !== body.provider)) return false;
    if (Object.hasOwn(body, 'requestId') && (typeof body.requestId !== 'string'
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.requestId))) return false;
    if (Object.hasOwn(body, 'expectedPoints') && (!body.modelId || !Number.isSafeInteger(body.expectedPoints)
        || body.expectedPoints < 1 || body.expectedPoints > 1000)) return false;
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

/** @param {object} receipt 额度服务收据。@returns {object} 可公开的额度字段，不含账户与预留令牌。 */
function withQuota(result, receipt) {
    if (receipt && [receipt.limit, receipt.used, receipt.remaining].every(Number.isFinite)) {
        const { limit, used, remaining, nextResetAt } = receipt;
        result.body.quota = { limit, used, remaining, nextResetAt: nextResetAt ?? null };
    }
    return result;
}

/** @param {object} raw 模型实际输出。@param {object} body 本轮经过审核的候选。@returns {object} 唯一匹配的动作或错误。 */
function validateGenerated(raw, body, selected) {
    if (raw?.provider !== body.provider || !validModelId(raw?.model)) return failure(502, 'provider_unavailable');
    // 允许供应商为别名返回有日期的快照；不把一档模型的响应标为另一档。
    const suffix = raw.model.slice(selected.modelId.length);
    const matchesSelection = raw.model === selected.modelId ||
        (raw.model.startsWith(selected.modelId) && /^-(?:\d{8}|\d{4}-\d{2}-\d{2}|\d{3})$/.test(suffix));
    if (body.modelId && !matchesSelection) return failure(502, 'provider_unavailable');
    let choice;
    try {
        if (typeof raw.text === 'string' && raw.text.length <= 512) choice = JSON.parse(raw.text);
    } catch {
        // 与其他无效或未获准的模型决定同样处理。
    }
    const matched = allowedChoice(choice, body.summary.currentCardId)
        && body.eligibleChoices.find(item => item.action === choice.action && item.cardId === choice.cardId);
    if (!matched) return failure(422, 'invalid_coach_decision');
    return { status: 200, body: { success: true, provider: raw.provider, model: raw.model,
        ...(matchesSelection ? { modelId: selected.id } : {}), decision: { action: matched.action, cardId: matched.cardId } } };
}

/** @param {unknown} error 供应商异常。@returns {object} 不包含上游文本的结果。 */
function providerFailure(error) {
    return error instanceof CoachProviderError ? failure(error.status, error.code) : failure(502, 'provider_unavailable');
}

/**
 * 处理本轮教练请求。先验证、检查配置、按模型预留点数，合格结果才确认扣费。
 * @param {object} body 有限状态、供应商、可选产品型号和幂等 ID。
 * @param {string} userId 已验证的账号，永不传给供应商。
 * @param {object} services 模型配置、额度预留/确认/释放、生成器和无内容的日志回调。
 * @returns {Promise<object>} HTTP 状态、真实模型、动作和可公开的额度。
 */
export async function runCoach(body, userId, services) {
    if (!userId) return failure(401, 'authentication_required');
    if (!validRequest(body)) return failure(400, 'invalid_coach_request');
    const { summary, eligibleChoices } = body;
    if (summary.effort === 'pain' || summary.effort === 'high' || summary.intent === 'pause'
        || summary.quality === 'insufficient' || eligibleChoices.length === 1) return failure(422, 'local_guidance_required');
    const selected = resolvePracticeModel(body.modelId ?? DEFAULT_MODEL[body.provider]);
    return runBilledPractice(userId, selected, services, async generate =>
        validateGenerated(await generate(coachPrompt(body), selected), body, selected));
}

/** Reserve once, charge a validated result, and release a hold when generation fails. */
export async function runBilledPractice(userId, selected, { prepare, reserve, commit, release, generate, onFailure = () => {} }, assess) {
    if (prepare) {
        try { await prepare(selected); } catch (error) {
            onFailure('configuration');
            return providerFailure(error);
        }
    }
    let receipt;
    try {
        receipt = await reserve(userId, selected);
        if (!receipt) return failure(429, 'coach_quota_reached');
        if (receipt.ok === false) return withQuota(failure(receipt.status, receipt.reason), receipt);
    } catch {
        onFailure('quota');
        return failure(503, 'coach_unavailable');
    }
    let result;
    try {
        result = await assess(generate);
    } catch (error) {
        result = providerFailure(error);
    }
    try {
        if (result.status !== 200) {
            onFailure(result.body.error === 'invalid_coach_decision' ? 'decision' : 'model');
            if (release) {
                const refunded = await release(receipt);
                if (!refunded?.ok) return failure(503, 'coach_unavailable');
                return withQuota(result, refunded);
            }
            return result;
        }
        if (commit) {
            const charged = await commit(receipt);
            if (!charged?.ok) return withQuota(failure(charged?.status || 503, charged?.reason || 'coach_unavailable'), charged);
            return withQuota(result, charged);
        }
        return withQuota(result, receipt);
    } catch {
        onFailure('quota');
        return failure(503, 'coach_unavailable');
    }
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
