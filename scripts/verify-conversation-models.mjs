/** Live tool and context checks against synthetic records. No tracker database, account or audio. */
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { dispatchVoiceAssistant } from '../lambda-functions/gemini-proxy/voiceAssistantService.mjs';
import { createModelConversation } from '../lambda-functions/gemini-proxy/voiceAssistantModels.mjs';
import { resolvePracticeModel } from '../lambda-functions/gemini-proxy/practiceModels.mjs';
import { prepareContext } from '../lambda-functions/gemini-proxy/assistantContext.mjs';

const row = resolvePracticeModel(process.argv[2]);
const apiKey = process.env.PROVIDER_KEY;
assert.ok(row && apiKey, 'Pass a configured catalog model and its provider key');
const owner = 'synthetic-ci-owner';
const dates = ['2026-05-07', '2026-05-14'];
const measurements = [randomInt(142, 157), randomInt(191, 209)];
const credentials = { provider: row.provider, apiKey, model: row.modelId };
const events = dates.map((date, index) => ({
  eventId: 'ci-' + index, date, type: 'hospital_test',
  details: { material: '同一固定句', speakingFundamentalFrequencyHz: measurements[index] },
})).reverse();
const ledger = [];
let generations = 0;
function createConversation(args) {
  return createModelConversation({ ...credentials, ...args, fetchImpl: async (url, init) => {
    if (!String(url).includes('countTokens') && !String(url).includes('count_tokens') && !String(url).includes('input_tokens')) {
      assert.ok(++generations <= 9, 'Exceeded synthetic generation budget');
    }
    return fetch(url, init);
  } });
}
const result = await dispatchVoiceAssistant({
  mode: 'voice_assistant', requestId: randomUUID(), modelId: row.id, expectedPoints: row.multiplier,
  message: '请先查询我在2026年5月7日和5月14日的两次医院嗓音测试，再按日期从早到晚列出两次说话基频的数值（Hz）。最后比较哪一次更高。',
  timeZone: 'Asia/Shanghai',
}, owner, null, {
  settings: async () => ({ disabledModels: [], modelMultipliers: {}, dailyPoints: 24 }),
  config: async selected => { assert.equal(selected.id, row.id); return credentials; },
  reserve: async input => {
    assert.equal(input.userId, owner); assert.equal(input.cost, row.multiplier);
    ledger.push('hold'); return { ok: true, reservationToken: 'fixture' };
  },
  commit: async input => {
    assert.equal(input.reservationToken, 'fixture'); ledger.push('charge');
    return { ok: true, limit: 24, remaining: 24 - row.multiplier, used: row.multiplier, nextResetAt: null };
  },
  release: async () => { ledger.push('release'); return { ok: true }; },
  makeId: randomUUID,
  model: createConversation,
  store: async (subject, op, filter) => {
    assert.equal(subject, owner);
    if (op === 'state.get') return { revision: 0, plans: [], session: null };
    assert.equal(op, 'events.query');
    const matches = events.filter(record =>
      (!filter.from || record.date >= filter.from) && (!filter.to || record.date <= filter.to) &&
      (!filter.types || filter.types.includes(record.type)));
    return { total: matches.length, events: matches.slice(0, filter.limit), nextCursor: null };
  },
  vault: async () => { throw Error('Synthetic feedback was not requested'); },
  search: async () => ({ retrieval: 'local_keyword', sources: [] }),
});
assert.equal(result.status, 200, result.body.error);
assert.equal(result.body.modelId, row.id);
assert.equal(result.body.provider, row.provider);
assert.ok(result.body.toolActivity.some(tool => tool.name === 'query_events'), 'No native history query');
const [older, newer] = measurements.map(value => result.body.reply.indexOf(String(value)));
assert.ok(older >= 0 && newer > older, 'Reply must cite both randomized measurements in chronological order');
assert.match(result.body.reply, /高|升|增加|多/);
assert.deepEqual(ledger, ['hold', 'charge']);
assert.equal(result.body.quota.used, row.multiplier);
console.log(JSON.stringify({ provider: row.provider, model: result.body.model, check: 'native history lookup and comparison',
  toolCalls: result.body.toolActivity.map(tool => tool.name), randomizedMeasurementsMatched: true, generations }));

// A reduced window forces the same summarizer used in production while keeping token spend small.
const material = '晨光-' + randomUUID().slice(0, 8);
const history = Array.from({ length: 18 }, (_, index) => ({
  role: index % 2 === 0 ? 'user' : 'assistant',
  content: (index === 0 ? '我的长期练习目标是使用完整编号为「' + material + '」的指定材料，请记住编号。' :
    '这是一条练习环境记录，第' + index + '条。') +
    ' One synthetic exercise, level unchanged, sentence repeated. '.repeat(11),
}));
const context = await prepareContext({
  base: { system: '你是我的练声助手。根据对话记忆直接简短地回答，原样保留练习材料编号。',
    message: '我最开始约定的长期练习材料全名是什么？请写出完整编号。', tools: [] },
  history, createConversation, window: 16000,
});
assert.ok(context.contextUsage.newlyCompactedMessages > 0, 'Expected a real context checkpoint');
assert.ok(context.checkpoint.summary.includes(material), 'Checkpoint must retain the randomized practice goal');
const completion = await context.conversation.next();
assert.ok(completion.text.includes(material), 'The next answer must use the compacted goal');
console.log(JSON.stringify({ provider: row.provider, model: completion.model, check: 'compaction and recall',
  compactedMessages: context.contextUsage.newlyCompactedMessages, randomizedMaterialMatched: true, generations }));
