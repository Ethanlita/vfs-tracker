// @vitest-environment node
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { adminFeedback } from '../../../lambda-functions/gemini-proxy/adminFeedback.mjs';
import { runAssistantFeedback } from '../../../lambda-functions/gemini-proxy/assistantFeedback.mjs';
import { submitAssistantFeedback } from '../../../src/utils/assistantFeedbackClient.js';

function fixture() {
  const objects = new Map();
  let sequence = 0;
  let time = Date.UTC(2026, 11, 1);
  const storage = {
    read: async key => objects.get(key) || null,
    write: async (key, body, type, match) => {
      if (match ? objects.get(key)?.etag !== match : objects.has(key)) throw Object.assign(new Error(), { name: 'PreconditionFailed' });
      objects.set(key, { body: Buffer.from(body), etag: String(++sequence) });
    },
    remove: async key => { objects.delete(key); },
    nextOwner: async (prefix, after) => {
      const owners = [...new Set([...objects.keys()].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length).split('/')[0]))].sort();
      return owners.find(owner => !after || owner > after) || null;
    },
    list: async (prefix, cursor, max) => {
      const keys = [...objects.keys()].filter(k => k.startsWith(prefix)).sort();
      const from = Number(cursor || 0);
      return { keys: keys.slice(from, from + max), nextCursor: from + max < keys.length ? String(from + max) : undefined };
    },
  };
  return {
    call: (op, input, owner = 'alice') => runAssistantFeedback(owner, op, input, { storage, now: () => time }),
    later: days => { time += days * 86400000; }, objects, storage,
  };
}
const context = { messages: [{ role: 'user', text: '再试一次' }], timeline: [{ parameters: { algorithm: 'test-1' } }] };
const key = { feedbackId: 'feedback-123' };
const draft = { ...key, sessionId: 'session-1', context, rating: 3, text: '最后一个字误判了', consent: { version: 1, context: true, audio: true } };
const bytes = Buffer.from([0, 129, 172, 255]);
const spec = { id: 'A', mime: 'audio/webm;codecs=opus', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
const begin = { ...draft, recordings: [spec] };
const chunk = { ...key, recordingId: 'A', index: 0, data: bytes.toString('base64') };
const is = code => err => err.code === code;

describe('private practice feedback', () => {
  it('preserves the complete context, verifies original audio and can be retried safely', async () => {
    const { call } = fixture();
    await call('feedback.begin', begin);
    await assert.rejects(call('feedback.submit', key), is('feedback_upload_incomplete'));
    await call('feedback.chunk', chunk);
    await call('feedback.chunk', chunk);
    assert.equal((await call('feedback.submit', key)).recordingCount, 1);
    assert.equal((await call('feedback.begin', begin)).status, 'submitted');
    assert.equal((await call('feedback.submit', key)).status, 'submitted');
    const saved = await call('feedback.get', key);
    assert.deepEqual(saved.context, context);
    assert.equal(saved.text, draft.text);
    assert.equal(saved.consent.modelTraining, false);
    assert.equal((await call('feedback.readChunk', chunk)).data, chunk.data);
    assert.deepEqual((await call('feedback.list', {}, 'bob')).items, []);
    for (const op of ['feedback.get','feedback.readChunk','feedback.chunk','feedback.submit']) {
      await assert.rejects(call(op, chunk, 'bob'), is('feedback_not_found'));
    }
    await call('feedback.delete', key, 'bob');
    assert.equal((await call('feedback.get', key)).status, 'submitted');
  });
  it('rejects missing consent, credentials in context, corrupt bytes and conflicting attempts', async () => {
    const { call } = fixture();
    const consent = draft.consent;
    await assert.rejects(call('feedback.begin', { ...begin, consent: { ...consent, audio: false } }), is('feedback_audio_consent_required'));
    await assert.rejects(call('feedback.begin', { ...begin, consent: { ...consent, context: false } }), is('feedback_consent_required'));
    await assert.rejects(call('feedback.begin', { ...begin, context: { auth: { accessToken: 'secret' } } }), is('feedback_context_contains_secrets_or_audio'));
    await call('feedback.begin', begin);
    await assert.rejects(call('feedback.begin', { ...begin, text: 'changed' }), is('feedback_id_reused'));
    await assert.rejects(call('feedback.chunk', { ...chunk, data: 'YQ==' }), is('invalid_feedback_chunk'));
    await call('feedback.chunk', { ...chunk, data: Buffer.from('diff').toString('base64') });
    await assert.rejects(call('feedback.chunk', chunk), is('feedback_chunk_conflict'));
    await assert.rejects(call('feedback.submit', key), is('feedback_audio_digest_mismatch'));
  });
  it('withdraws original files and all submitted context and rejects late begins or chunks', async () => {
    const { call, objects } = fixture();
    await call('feedback.begin', begin);
    await call('feedback.chunk', chunk);
    await call('feedback.delete', key);
    await call('feedback.delete', key);
    assert.equal(objects.size, 1);
    assert.deepEqual(Object.keys(JSON.parse([...objects.values()][0].body)).sort(), ['expiresAt','feedbackId','status']);
    assert.deepEqual((await call('feedback.list', {})).items, []);
    await assert.rejects(call('feedback.chunk', chunk), is('feedback_gone'));
    const late = { feedbackId: 'late-begin' };
    await call('feedback.delete', late);
    await assert.rejects(call('feedback.begin', { ...begin, ...late }), is('feedback_gone'));
  });
  it('removes a chunk that was authorized before withdrawal, but arrived afterwards', async () => {
    const { call, storage, objects } = fixture();
    await call('feedback.begin', begin);
    const original = storage.write;
    storage.write = async (path, ...args) => {
      if (path.includes('/recordings/')) await call('feedback.delete', key);
      return original(path, ...args);
    };
    await assert.rejects(call('feedback.chunk', chunk), is('feedback_gone'));
    assert.equal([...objects.keys()].filter(k => k.includes('/recordings/')).length, 0);
  });
  it('makes expired items invisible even when bucket lifecycle deletion is pending', async () => {
    const { call, later } = fixture();
    await call('feedback.begin', begin);
    later(90);
    await assert.rejects(call('feedback.get', key), is('feedback_gone'));
    await assert.rejects(call('feedback.chunk', chunk), is('feedback_gone'));
    assert.deepEqual((await call('feedback.list', {})).items, []);
    assert.equal((await call('feedback.delete', key)).status, 'deleted');
  });

  it('round-trips a 200K-character thread with tool receipts while both inboxes read only metadata', async () => {
    const { call, storage, objects } = fixture();
    const longContext = { ratingScale: 'three-choice-v1',
      messages: Array.from({ length: 200 }, (_,i) => ({ role: i % 2 ? 'assistant' : 'user', text: '练'.repeat(1000) })),
      toolReceipts: Array.from({ length: 200 }, (_,i) => ({ index: i, result: { note: '复核'.repeat(500) } })),
    };
    const local = { ...draft, context: longContext, recordings: [], consent: { ...draft.consent, audio: false } };
    assert.ok(Buffer.byteLength(JSON.stringify(longContext)) > 1024 * 1024);
    await submitAssistantFeedback(call, local);
    assert.deepEqual((await call('feedback.get', key)).context, longContext);
    const manifest = [...objects.entries()].find(([path]) => path.includes('/manifests/'))[1];
    assert.ok(manifest.body.length < 2048);
    assert.equal((await submitAssistantFeedback(call, local)).status, 'submitted');
    const read = storage.read;
    storage.read = path => { assert.ok(!path.includes('/contexts/')); return read(path); };
    const adminEvent = { resource: '/admin/assistant-feedback', httpMethod: 'POST', requestContext: {
      accountId:'111111111111', identity:{ userArn:'arn:aws:iam::111111111111:user/reviewer' },
    } };
    const inbox = await adminFeedback(adminEvent,{ op:'list' },{ storage, now:() => Date.UTC(2026,11,1) });
    assert.equal(inbox.items[0].ratingScale, 'three-choice-v1');
    assert.equal((await call('feedback.list', {})).items[0].rating, local.rating);
    assert.deepEqual((await call('feedback.list', {}, 'bob')).items, []);
    storage.read = read;
    await call('feedback.delete', key);
    assert.equal(objects.size, 1);
  });
  it('resumes an interrupted context write and cleans up a context arriving after withdrawal', async () => {
    const { call, storage, objects } = fixture();
    const write = storage.write;
    storage.write = async (path,...args) => {
      if (path.includes('/contexts/')) throw new Error('network interruption');
      return write(path,...args);
    };
    await assert.rejects(call('feedback.begin', { ...begin, recordings:[] }), /network interruption/);
    await assert.rejects(call('feedback.submit', key), is('feedback_upload_incomplete'));
    storage.write = write;
    await call('feedback.begin', { ...begin, recordings:[] });
    await call('feedback.submit', key);
    const late = { feedbackId:'late-context' };
    storage.write = async (path,...args) => {
      if (path.includes('/contexts/')) await call('feedback.delete', late);
      return write(path,...args);
    };
    await assert.rejects(call('feedback.begin', { ...begin, ...late }), is('feedback_gone'));
    assert.ok(![...objects.keys()].some(k => k.includes('/contexts/late-context')));
  });
  it('reads inline v1 manifests and blocks oversize feedback before an upload starts', async () => {
    const { call, objects } = fixture();
    const path = 'assistant-feedback/v1/' + createHash('sha256').update('alice').digest('hex') + '/manifests/feedback-123.json';
    objects.set(path, { etag:'1', body: Buffer.from(JSON.stringify({ ...draft, schemaVersion:1, recordings:[],
      status:'submitted', createdAt:'2026-12-01', expiresAt:'2027-01-01' })) });
    assert.deepEqual((await call('feedback.get',key)).context, draft.context);
    await assert.rejects(submitAssistantFeedback(() => { throw Error('unexpected network'); },
      { ...draft, context:{ message:'a'.repeat(4*1024*1024) }, recordings:[] }), /4 MiB/);
  });

  it('client sends both portions of a large original blob and zero bytes when audio is declined', async () => {
    const { call, objects } = fixture();
    const file = new Uint8Array(512 * 1024 + 3).fill(195);
    const blob = new Blob([file], { type: 'audio/wav' });
    const local = { ...draft, recordings: [{ id: 'A', blob }] };
    const progress = [];
    const receipt = await submitAssistantFeedback(call, local, { onProgress: p => progress.push(p.uploadedBytes) });
    assert.equal(receipt.status, 'submitted');
    assert.deepEqual(progress, [0, 512 * 1024, file.length]);
    const parts = await Promise.all([0, 1].map(async index => {
      const part = await call('feedback.readChunk', { ...chunk, index });
      return Buffer.from(part.data, 'base64');
    }));
    assert.deepEqual(Buffer.concat(parts), Buffer.from(file));
    const textOnly = { ...local, feedbackId: 'text-only', consent: { ...local.consent, audio: false } };
    assert.equal((await submitAssistantFeedback(call, textOnly)).recordingCount, 0);
    assert.equal([...objects.keys()].filter(k => k.includes('/recordings/')).length, 2);
  });
});

describe('private team replies', () => {
  const admin = { resource: '/admin/assistant-feedback', httpMethod: 'POST', requestContext: {
    accountId: '111111111111', identity: { userArn: 'arn:aws:iam::111111111111:user/reviewer' },
  } };
  it('publishes one reply for the submitting owner, preserves old ratings, and removes the reply on withdrawal', async () => {
    const { call, storage } = fixture();
    const options = { storage, now: () => Date.UTC(2026,11,1) };
    const list = () => adminFeedback(admin, { op: 'list' }, options);
    await call('feedback.begin', { ...begin, recordings: [], context: { ratingScale: 'three-choice-v1' } });
    assert.deepEqual((await list()).items, []);
    await call('feedback.submit', key);
    const [entry] = (await list()).items;
    assert.equal(entry.ratingScale, 'three-choice-v1');
    const request = { op: 'reply', key: entry.key, text: '我们已经修正这个字的边界。' };
    const response = await adminFeedback(admin, request, options);
    assert.deepEqual(await adminFeedback(admin, request, options), response);
    await assert.rejects(adminFeedback(admin, { ...request, text: '不同回复' }, options), { status: 409 });
    assert.deepEqual((await call('feedback.list', {})).items[0].teamReply, response.teamReply);
    assert.equal((await call('feedback.get', key)).teamReply.text, request.text);
    assert.deepEqual((await call('feedback.list', {}, 'bob')).items, []);
    assert.equal((await list()).items[0].teamReply.text, request.text);
    assert.deepEqual((await adminFeedback(admin, { op: 'list' }, { storage, now: () => Date.UTC(2027,5,1) })).items, []);
    await call('feedback.delete', key);
    assert.equal((await storage.list('assistant-feedback/', undefined, 30)).keys.length, 1);
    await assert.rejects(adminFeedback(admin, request, options), { status: 410 });
  });
  it('lists only the selected practice card diagnostics without reading its context or recording', async () => {
    const { call, storage } = fixture();
    const card = { title: '一句话嗓音分析', stage: 'boundary-editor', algorithmVersion: 'test-1',
      attemptCount: 2, candidateBoundaryCount: 10, expectedBoundaryCount: 9, markedWords: 0 };
    const submission = { ...draft, recordings: [], consent: { ...draft.consent, audio: false },
      context: { feedbackTarget: { kind: 'practice-card' }, practiceCard: { ...card, localOnly: 'do not project' } } };
    await call('feedback.begin', submission);
    await call('feedback.submit', key);
    const other = { feedbackId: 'reply-only' };
    await call('feedback.begin', { ...submission, ...other, context: { feedbackTarget: { kind: 'reply' }, practiceCard: card } });
    await call('feedback.submit', other);
    const read = storage.read;
    storage.read = path => { assert.ok(!/\/(?:contexts|recordings)\//.test(path)); return read(path); };
    const { items } = await adminFeedback(admin, { op: 'list' }, { storage, now: () => Date.UTC(2026,11,1) });
    assert.deepEqual(items.find(row => row.feedbackId === key.feedbackId).practiceCard, card);
    assert.ok(!('practiceCard' in items.find(row => row.feedbackId === other.feedbackId)));
  });
  it('pages through manifests without listing or reading audio chunk keys', async () => {
    const { call, storage } = fixture();
    for (let i=0; i<27; i++) {
      const feedbackId = 'note-' + String(i).padStart(2,'0');
      await call('feedback.begin', { ...begin, feedbackId, recordings: [] });
      await call('feedback.submit', { feedbackId });
    }
    const listed = [];
    const options = { storage: { ...storage, list: (...args) => {
      listed.push(args[0]); return storage.list(...args);
    } }, now: () => Date.UTC(2026,11,1) };
    const first = await adminFeedback(admin,{ op:'list' },options);
    const second = await adminFeedback(admin,{ op:'list', cursor:first.nextCursor },options);
    assert.equal(first.items.length,24);
    assert.equal(second.items.length,3);
    assert.equal(second.nextCursor,null);
    assert.equal(new Set([...first.items,...second.items].map(row => row.key)).size,27);
    assert.ok(listed.every(prefix => prefix.endsWith('/manifests/')));
  });
  it('rejects Cognito traffic, foreign principals, forged body fields and the public proxy resource', async () => {
    const input = { op: 'list', role: 'admin', requestContext: admin.requestContext };
    for (const event of [{}, { ...admin, resource: '/gemini-proxy' },
      { ...admin, requestContext: { ...admin.requestContext, accountId: '222222222222' } },
      { ...admin, requestContext: { ...admin.requestContext, authorizer: { claims: { sub: 'alice' } } } }]) {
      await assert.rejects(adminFeedback(event, input), { status: 403 });
    }
  });
});
