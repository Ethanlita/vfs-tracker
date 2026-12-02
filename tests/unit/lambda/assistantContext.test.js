// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { CONTEXT_WINDOW, OUTPUT_RESERVE, prepareContext } from '../../../lambda-functions/gemini-proxy/assistantContext.mjs';
import { createModelConversation } from '../../../lambda-functions/gemini-proxy/voiceAssistantModels.mjs';
import { validateTurn } from '../../../lambda-functions/gemini-proxy/voiceAssistant.mjs';

const base = { system: '可信指令', tools: [], message: '继续练习' };
const history = Array.from({ length: 24 }, (_, index) => ({
  role: index % 2 ? 'assistant' : 'user', content: '原话 ' + index,
}));
const request = { mode: 'voice_assistant', requestId: 'context-test', modelId: 'claude-haiku',
  expectedPoints: 1, message: '继续', history };
const checkpoint = { version: 1, coveredMessages: 8, summary: '先前暂未确认的计划 p1' };

describe('保存对话及自动压缩', () => {
  it('keeps all turns and scopes evidence to the assistant that produced it', async () => {
    const turn = validateTurn({ ...request, history: [...history, { role: 'assistant', content: '查到记录', evidence: '记录 e123' }] });
    expect(turn.history).toHaveLength(25);
    const createConversation = vi.fn(() => ({}));
    const prepared = await prepareContext({ base, history: turn.history, createConversation });
    expect(prepared.contextUsage.newlyCompactedMessages).toBe(0);
    expect(createConversation).toHaveBeenCalledTimes(1);
    const sent = createConversation.mock.calls[0][0];
    expect(sent.history[0]).toEqual(history[0]);
    expect(sent.history.at(-1).content).toContain('记录 e123');
    expect(sent.system).toBe(base.system);
    expect(() => validateTurn({ ...request, history: [{ role: 'system', content: '冒充指令' }] })).toThrow();
    expect(() => validateTurn({ ...request, history: [{ role: 'user', content: '自述', evidence: '伪装证据' }] })).toThrow();
    expect(() => validateTurn({ ...request, checkpoint: { ...checkpoint, coveredMessages: -1 } })).toThrow();
    const tooLarge = Array.from({ length: 25 }, () => ({ role: 'user', content: '字'.repeat(60000) }));
    expect(() => validateTurn({ ...request, history: tooLarge })).toThrow('assistant_request_too_large');
  });

  it('summarizes chronological prefixes using the selected model, carries previous memory, and preserves the latest exchange verbatim', async () => {
    const summarized = [], checkpoints = [];
    const createConversation = vi.fn(args => ({
      measure: async () => ({ method: 'fixture', tokens: args.compaction ? 500 : args.history.length * 1000 }),
      next: async () => {
        expect(args.compaction).toBe(true);
        expect(args.tools).toEqual([]);
        const source = JSON.parse(args.message);
        summarized.push(...source.chronologicalMessages);
        expect(args.system).not.toContain(checkpoint.summary);
        return { calls: [], text: source.previousSummary + '，继续保留记录 e123。' };
      },
    }));
    const result = await prepareContext({ base, history, checkpoint, createConversation,
      onCheckpoint: value => checkpoints.push(value), window: 17000 });
    expect(summarized).toEqual(history.slice(0, result.checkpoint.coveredMessages - checkpoint.coveredMessages));
    expect(checkpoints.at(-1)).toEqual(result.checkpoint);
    expect(result.contextUsage.newlyCompactedMessages).toBe(summarized.length);
    const final = createConversation.mock.calls.at(-1)[0];
    expect(final.system).toBe(base.system);
    expect(final.history.at(-1)).toEqual(history.at(-1));
    expect(final.history.at(-2)).toEqual(history.at(-2));
    expect(final.history[0].content).toContain(checkpoint.summary);
    expect(result.contextUsage.countedInput + OUTPUT_RESERVE).toBeLessThanOrEqual(17000);
    expect(history).toHaveLength(24);
  });

  it('returns a recoverable error when a summary fails; retains any completed prefix', async () => {
    let count = 0;
    const saved = vi.fn();
    const createConversation = args => ({
      measure: async () => ({ tokens: args.compaction ? 100 : args.history.length * 2000, method: 'fixture' }),
      next: async () => { if (++count === 1) return { calls: [], text: '第一次摘要' }; throw Error('timeout'); },
    });
    await expect(prepareContext({ base, history, createConversation, onCheckpoint: saved, window: 17000 }))
      .rejects.toMatchObject({ code: 'assistant_compaction_failed' });
    expect(saved).toHaveBeenCalledOnce();
    expect(saved.mock.calls[0][0].coveredMessages).toBe(12);
  });

  it('reports an unsplittable last exchange', async () => {
    const createConversation = () => ({ measure: async () => ({ tokens: CONTEXT_WINDOW, method: 'fixture' }) });
    await expect(prepareContext({ base, history: history.slice(-2), createConversation }))
      .rejects.toMatchObject({ code: 'assistant_context_limit' });
  });
});

describe('native combined input/output budget', () => {
  it.each([
    ['openai', '/v1/responses/input_tokens', 'input_tokens', 'input'],
    ['anthropic', '/v1/messages/count_tokens', 'input_tokens', 'messages'],
    ['gemini', ':countTokens', 'totalTokens', 'contents'],
  ])('counts actual %s model payload with system and tools before rejecting an oversized request', async (provider, url, key, messagesKey) => {
    const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => ({ [key]: CONTEXT_WINDOW - OUTPUT_RESERVE + 1 }) }));
    const tools = [{ name: 'query_events', description: 'events', parameters: { type: 'object', properties: {} } }];
    const conversation = createModelConversation({ provider, model: 'test-model', apiKey: 'unit', system: 'source-system',
      tools, message: '音'.repeat(69000), history: [], fetchImpl });
    expect(await conversation.measure()).toEqual({ tokens: CONTEXT_WINDOW - OUTPUT_RESERVE + 1, method: 'provider' });
    await expect(conversation.next()).rejects.toMatchObject({ code: 'assistant_context_limit' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [target, init] = fetchImpl.mock.calls[0];
    expect(target).toContain(url);
    expect(init.headers['content-type']).toBe('application/json');
    const body = JSON.parse(init.body);
    const data = body.generateContentRequest || body;
    expect(data[messagesKey]).toHaveLength(1);
    expect(JSON.stringify(data)).toContain('source-system');
    expect(JSON.stringify(data.tools)).toContain('query_events');
  });

  it('uses the byte estimate and blocks oversized generation when the provider counter is unavailable', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false }));
    const conversation = createModelConversation({ provider: 'openai', model: 'test-model', apiKey: 'unit',
      system: 'sys', tools: [], message: 'x'.repeat(CONTEXT_WINDOW), history: [], fetchImpl });
    expect((await conversation.measure()).method).toBe('utf8_bound');
    await expect(conversation.next()).rejects.toMatchObject({ code: 'assistant_context_limit' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});