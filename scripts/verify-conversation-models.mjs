/** Live tool and context checks against synthetic records. No tracker database, account or audio. */
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { dispatchVoiceAssistant } from '../lambda-functions/gemini-proxy/voiceAssistantService.mjs';
import { createModelConversation } from '../lambda-functions/gemini-proxy/voiceAssistantModels.mjs';
import { resolvePracticeModel } from '../lambda-functions/gemini-proxy/practiceModels.mjs';
import { runAssistantStore } from '../lambda-functions/gemini-proxy/assistantStore.mjs';
import { prepareContext } from '../lambda-functions/gemini-proxy/assistantContext.mjs';

const row = resolvePracticeModel(process.argv[2]);
const apiKey = process.env.PROVIDER_KEY;
assert.ok(row && apiKey, 'Pass a configured catalog model and its provider key');
const mode = process.argv[3];
assert.ok(['full', 'quick'].includes(mode), 'Choose a full or quick synthetic model check');
const credentials = { provider: row.provider, apiKey, model: row.modelId };
let generations = 0;
let counts = 0;
function createConversation(args) {
  return createModelConversation({ ...credentials, ...args, fetchImpl: async (url, init) => {
    if (/:countTokens$|\/(?:count_tokens|input_tokens)$/.test(String(url))) {
      assert.ok(++counts <= 2, 'Exceeded synthetic token-count budget');
    } else {
      assert.ok(++generations <= (mode === 'full' ? 9 : 3), 'Exceeded synthetic generation budget');
    }
    const began = Date.now();
    try { return await fetch(url, init); }
    finally {
      console.log(JSON.stringify({ model: row.modelId, endpoint: String(url).split('/').pop()?.split(':').pop(),
        elapsedMs: Date.now() - began }));
    }
  } });
}

async function checkCounter() {
  const counter = createConversation({ system: 'Answer briefly.', message: 'What is one plus one?',
    history: [], tools: [] });
  const result = await counter.measure({ exact: true });
  assert.equal(result.method, 'provider', 'The real provider must return an exact count');
  assert.ok(Number.isSafeInteger(result.tokens) && result.tokens > 0);
  assert.equal(counts, 1);
  assert.equal(generations, 0);
  console.log(JSON.stringify({ provider: row.provider, model: row.modelId, check: 'native token count', tokens: result.tokens }));
}

async function checkShortExchange() {
  const code = 'J-' + randomUUID().slice(0, 8);
  const toolName = 'get_material';
  const conversation = createConversation({
    signal: AbortSignal.timeout(23500),
    system: 'Use the available tool to find the material ID. Then reply only with that ID, exactly as returned.',
    message: 'Look up my material ID.', history: [],
    tools: [{ name: toolName, description: 'Looks up the current material ID.',
      parameters: { type: 'object', properties: {} } }],
  });
  const first = await conversation.next();
  assert.equal(first.calls.length, 1, 'Expected one native tool invocation');
  assert.equal(first.calls[0].name, toolName);
  const final = await conversation.next([{ id: first.calls[0].id, name: toolName, value: { materialId: code } }]);
  assert.equal(final.calls.length, 0);
  assert.ok(final.text.includes(code), 'The reply must contain the identifier returned by the tool');
  console.log(JSON.stringify({ provider: row.provider, model: final.model, check: 'medium effort native tool round trip',
    randomizedIdentifierMatched: true, generations }));
  const summaryCode = 'M-' + randomUUID().slice(0, 8);
  const compactor = createConversation({
    compaction: true, system: 'Summarize the practice goal in one short sentence, preserving the exact material ID.',
    message: JSON.stringify({ chronologicalMessages: [
      { role: 'user', content: 'My goal is to practice using material ' + summaryCode + '.' },
      { role: 'assistant', content: 'We can revisit that goal next time.' },
    ] }), history: [], tools: [],
  });
  const summary = await compactor.next();
  assert.equal(summary.calls.length, 0);
  assert.ok(summary.text.includes(summaryCode), 'The compact summary must preserve the identifier');
  assert.equal(generations, 3);
  console.log(JSON.stringify({ provider: row.provider, model: summary.model, check: 'low effort summary',
    randomizedIdentifierMatched: true, generations }));
}

async function checkFullExchange() {
  const owner = 'synthetic-ci-owner';
  const dates = ['2026-05-07', '2026-05-14'];
  const measurements = [randomInt(142, 157), randomInt(191, 209)];
  const events = dates.map((date, index) => ({
    userId: owner, eventId: 'ci-' + randomUUID().slice(0, 8), date, type: 'hospital_test',
    details: { materialId: 'fixed-reading', algorithmVersion: 'synthetic-v1',
      metrics: { f0MedianHz: measurements[index] } },
  })).reverse();
  const ledger = [];
  const result = await dispatchVoiceAssistant({
    mode: 'voice_assistant', requestId: randomUUID(), modelId: row.id, expectedPoints: row.multiplier,
    message: '请汇总2026年5月7日至14日的医院嗓音测试，再查询逐条记录，核对两次朗读基频中位数。请用一个 JSON 对象回答，older 和 newer 各含原始事件 id 和数值 hz，higherId 填较高基频对应事件的完整 id。',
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
    store: async (subject, op, input) => {
      assert.equal(subject, owner);
      return runAssistantStore(subject, op, input, { store: {
        async *eventPages(userId) { assert.equal(userId, owner); yield events; },
        readState: async () => ({ revision: 0, plans: [], session: null }),
      } });
    },
    vault: async () => { throw Error('Synthetic feedback was not requested'); },
    search: async () => ({ retrieval: 'local_keyword', sources: [] }),
  });
  assert.equal(result.status, 200, result.body.error);
  assert.equal(result.body.modelId, row.id);
  assert.equal(result.body.provider, row.provider);
  assert.ok(result.body.toolActivity.some(tool => tool.name === 'query_events'), 'No native history query');
  const text = result.body.reply;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  assert.ok(start >= 0 && end > start, 'Reply must contain structured evidence');
  const evidence = JSON.parse(text.slice(start, end + 1));
  assert.equal(evidence.older?.id, events[1].eventId, 'Older event ID must come from the record');
  assert.equal(Number(evidence.older?.hz), measurements[0], 'Older event frequency incorrect');
  assert.equal(evidence.newer?.id, events[0].eventId, 'Newer event ID must come from the record');
  assert.equal(Number(evidence.newer?.hz), measurements[1], 'Newer event frequency incorrect');
  assert.equal(evidence.higherId, events[0].eventId, 'Comparison must identify the higher measurement');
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
}

if (mode === 'full') {
  await checkCounter();
  await checkFullExchange();
} else {
  await checkShortExchange();
}
