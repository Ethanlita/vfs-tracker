/** Owner-only consented feedback, independent of public voice events and model tools. */
import { createHash } from 'node:crypto';
import { feedbackStorage } from './assistantFeedbackStorage.mjs';

const ROOT = 'assistant-feedback/v1/';
const CHUNK = 512 * 1024;
const MAX_CONTEXT = 4 * 1024 * 1024;
// Leave room in synchronous Lambda request/response envelopes for UTF-8 escaping and metadata.
const MAX_ESCAPED_CONTEXT = 5.5 * 1024 * 1024;
const LIFE = 90 * 86400000;
const MIME = /^(audio\/[a-z0-9.+-]+|video\/webm|application\/octet-stream)(?:\s*;[a-z0-9="'., +_-]+)*$/i;
const hash = value => createHash('sha256').update(value).digest('hex');

function fail(code, status = 400) {
  throw Object.assign(new Error(code), { code, status, statusCode: status });
}
function keyId(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(id) || id === '.' || id === '..') fail('invalid_feedback_id');
  return id;
}
function isConflict(e) {
  return [409, 412].includes(e?.$metadata?.httpStatusCode) || ['PreconditionFailed','ConditionalRequestConflict'].includes(e?.name);
}
function specs(rows) {
  if (!Array.isArray(rows) || rows.length > 64) fail('invalid_feedback_recordings');
  const seen = new Set();
  let size = 0;
  const recordings = rows.map(row => {
    const id = keyId(row?.id);
    if (seen.has(id) || typeof row.mime !== 'string' || row.mime.length > 120 || !MIME.test(row.mime) ||
        !Number.isSafeInteger(row.size) || row.size <= 0 || typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256) ||
        (row.label !== undefined && (typeof row.label !== 'string' || row.label.length > 160))) fail('invalid_feedback_recording');
    seen.add(id);
    size += row.size;
    return { id, label: row.label || '', size: row.size, mime: row.mime, sha256: row.sha256 };
  });
  if (size > 64 * 1024 * 1024) fail('feedback_audio_limit', 413);
  return recordings;
}
function draft(input) {
  const c = input.consent;
  if (c?.version !== 1 || c.context !== true || typeof c.audio !== 'boolean') fail('feedback_consent_required');
  if (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5 ||
      typeof input.text !== 'string' || input.text.length > 4000) fail('invalid_feedback_rating_or_text');
  if (!input.context || typeof input.context !== 'object' || Array.isArray(input.context)) fail('invalid_feedback_context');
  const context = JSON.stringify(input.context);
  if (Buffer.byteLength(context) > MAX_CONTEXT || Buffer.byteLength(JSON.stringify(context)) > MAX_ESCAPED_CONTEXT) fail('feedback_context_limit', 413);
  if (/"(?:authorization|access_?token|id_?token|refresh_?token|api_?key|cookie|audioBase64|signedUrl|uploadUrl)"\s*:/i.test(context) ||
      /data:(?:audio|video)\/[\w.+-]+;base64,|[?&]X-Amz-Signature=/i.test(context)) fail('feedback_context_contains_secrets_or_audio');
  const recordings = specs(input.recordings);
  if (!c.audio && recordings.length) fail('feedback_audio_consent_required');
  return { sessionId: keyId(input.sessionId), context: input.context, rating: input.rating, text: input.text,
    consent: { version: 1, context: true, audio: c.audio, purpose: 'assistant-quality-review', modelTraining: false }, recordings };
}
/** 仅复制可在反馈列表展示的卡片诊断，列表无需读取完整上下文或录音对象。 */
function practiceCardSummary(context) {
  const card = context.practiceCard;
  if (context.feedbackTarget?.kind !== 'practice-card' || typeof card?.title !== 'string' || !card.title.trim()) return undefined;
  const summary = { title: card.title.trim().slice(0, 160) };
  for (const field of ['skill', 'exerciseId', 'materialId', 'stage', 'status', 'algorithmVersion', 'alignmentStatus']) {
    if (typeof card[field] === 'string' && card[field]) summary[field] = card[field].slice(0, 80);
  }
  for (const field of ['step', 'attemptCount', 'candidateBoundaryCount', 'expectedBoundaryCount', 'selectedWord', 'markedWords']) {
    if (Number.isSafeInteger(card[field]) && card[field] >= 0) summary[field] = card[field];
  }
  if (typeof card.message === 'string' && card.message) summary.message = card.message.slice(0, 400);
  return summary;
}
export function feedbackSummary(item, teamReply = null) {
  return { feedbackId: item.feedbackId, sessionId: item.sessionId, status: item.status, rating: item.rating,
    submittedAt: item.submittedAt || null, createdAt: item.createdAt, text: item.text,
    ratingScale: (item.ratingScale || item.context?.ratingScale) === 'three-choice-v1' ? 'three-choice-v1' : undefined,
    ...(item.practiceCard ? { practiceCard: item.practiceCard } : {}), teamReply,
    expiresAt: item.expiresAt, recordingCount: item.recordings.length };
}
export async function readFeedbackReply(storage, key) {
  const object = await storage.read(key);
  if (!object) return null;
  const { text, createdAt } = JSON.parse(object.body.toString('utf8'));
  return { text, createdAt };
}

async function purge(storage, prefix) {
  for (;;) {
    const { keys } = await storage.list(prefix, undefined, 100);
    if (!keys.length) return;
    await Promise.all(keys.map(k => storage.remove(k)));
  }
}
async function verify(storage, partKey, spec) {
  const sum = createHash('sha256');
  const count = Math.ceil(spec.size / CHUNK);
  for (let i = 0; i < count; i += 6) {
    const parts = await Promise.all(Array.from({ length: Math.min(6, count - i) }, (_, n) => storage.read(partKey(spec.id, i + n))));
    for (const part of parts) {
      if (!part) fail('feedback_upload_incomplete', 409);
      sum.update(part.body);
    }
  }
  if (sum.digest('hex') !== spec.sha256) fail('feedback_audio_digest_mismatch', 409);
}
function decode(data, length) {
  if (typeof data !== 'string' || data.length !== 4 * Math.ceil(length / 3) || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) fail('invalid_feedback_chunk');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length !== length || bytes.toString('base64') !== data) fail('invalid_feedback_chunk');
  return bytes;
}

/** owner comes from a verified authentication claim, never the request body. */
export async function runAssistantFeedback(owner, op, input = {}, options = {}) {
  if (typeof owner !== 'string' || !owner.trim()) fail('auth_required', 401);
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('invalid_feedback_input');
  const storage = options.storage || await feedbackStorage();
  const now = options.now?.() ?? Date.now();
  const time = new Date(now).toISOString();
  const expires = new Date(now + LIFE).toISOString();
  const home = ROOT + hash(owner) + '/';
  const manifestPrefix = home + 'manifests/';
  const replyKey = id => home + 'replies/' + id + '.json';
  async function readManifest(key) {
    const obj = await storage.read(key);
    return obj && { item: JSON.parse(obj.body.toString('utf8')), etag: obj.etag };
  }
  const gone = item => !item || item.status === 'deleted' || Date.parse(item.expiresAt) <= now;
  if (op === 'feedback.list') {
    if (input.cursor != null && (typeof input.cursor !== 'string' || input.cursor.length > 4096)) fail('invalid_feedback_cursor');
    const page = await storage.list(manifestPrefix, input.cursor || undefined, 24);
    const objects = await Promise.all(page.keys.map(readManifest));
    const items = await Promise.all(objects.filter(obj => !gone(obj?.item)).map(async ({ item }) =>
      feedbackSummary(item, item.status === 'submitted' ? await readFeedbackReply(storage, replyKey(item.feedbackId)) : null)));
    return { items: items.sort((a,b) => b.createdAt.localeCompare(a.createdAt)),
      nextCursor: page.nextCursor || null };
  }
  const feedbackId = keyId(input.feedbackId);
  const key = manifestPrefix + feedbackId + '.json';
  const contextKey = home + 'contexts/' + feedbackId + '.json';
  const folder = home + 'recordings/' + feedbackId + '/';
  const partKey = (id, index) => folder + id + '/' + index;
  const write = (item, match) => storage.write(key, Buffer.from(JSON.stringify(item)), 'application/json', match);
  async function contextBytes(item) {
    const object = await storage.read(contextKey);
    if (!object) fail('feedback_upload_incomplete', 409);
    if (hash(object.body) !== item.contextSha256) fail('feedback_context_digest_mismatch', 409);
    return object.body;
  }
  if (op === 'feedback.begin') {
    const values = draft(input);
    const signature = hash(JSON.stringify(values));
    const { context, ...metadata } = values;
    const bytes = Buffer.from(JSON.stringify(context));
    const item = { schemaVersion: 2, feedbackId, createdAt: time, expiresAt: expires, status: 'uploading',
      signature, contextSha256: hash(bytes), ratingScale: context.ratingScale === 'three-choice-v1' ? context.ratingScale : undefined,
      practiceCard: practiceCardSummary(context), ...metadata };
    try { await write(item); }
    catch (e) {
      if (!isConflict(e)) throw e;
      const prior = (await readManifest(key))?.item;
      if (gone(prior)) fail('feedback_gone', 410);
      if (prior.signature !== signature) fail('feedback_id_reused', 409);
      if (prior.schemaVersion === 1 || prior.status === 'submitted') return feedbackSummary(prior);
    }
    // Reserve the ID before writing context so a retry with a different payload cannot win.
    try { await storage.write(contextKey, bytes, 'application/json'); }
    catch (e) {
      if (!isConflict(e)) throw e;
      await contextBytes(item);
    }
    const active = (await readManifest(key))?.item;
    if (gone(active)) {
      await storage.remove(contextKey);
      fail('feedback_gone', 410);
    }
    return feedbackSummary(active);
  }
  let current = await readManifest(key);
  if (op === 'feedback.delete') {
    // Tombstone also covers a late begin or an in-flight chunk arriving after cancellation.
    for (let i = 0; current?.item.status !== 'deleted'; i++) {
      if (i >= 5) fail('feedback_changed', 409);
      const tombstone = { feedbackId, status: 'deleted', expiresAt: current?.item.expiresAt || expires };
      try { await write(tombstone, current?.etag); break; }
      catch (e) { if (!isConflict(e)) throw e; current = await readManifest(key); }
    }
    await purge(storage, folder);
    await Promise.all([storage.remove(contextKey), storage.remove(replyKey(feedbackId))]);
    return { feedbackId, status: 'deleted' };
  }
  if (!current) fail('feedback_not_found', 404);
  const item = current.item;
  if (gone(item)) fail('feedback_gone', 410);
  if (op === 'feedback.get') {
    const context = item.contextSha256 ? JSON.parse((await contextBytes(item)).toString('utf8')) : item.context;
    const reply = item.status === 'submitted' ? await readFeedbackReply(storage, replyKey(feedbackId)) : null;
    return { ...feedbackSummary(item, reply), consent: item.consent, context, recordings: item.recordings };
  }
  if (op === 'feedback.submit') {
    if (item.status === 'submitted') return feedbackSummary(item);
    if (item.contextSha256) await contextBytes(item);
    for (const spec of item.recordings) await verify(storage, partKey, spec);
    const submitted = { ...item, status: 'submitted', submittedAt: time };
    try { await write(submitted, current.etag); return feedbackSummary(submitted); }
    catch (e) {
      if (!isConflict(e)) throw e;
      const raced = (await readManifest(key))?.item;
      if (raced?.status === 'submitted') return feedbackSummary(raced);
      fail('feedback_changed', 409);
    }
  }
  if (!['feedback.chunk', 'feedback.readChunk'].includes(op)) fail('unknown_feedback_action');
  if (!item.consent.audio) fail('feedback_audio_consent_required', 403);
  const spec = item.recordings.find(row => row.id === input.recordingId);
  if (!spec) fail('feedback_recording_not_found', 404);
  if (!Number.isInteger(input.index) || input.index < 0 || input.index >= Math.ceil(spec.size / CHUNK)) fail('invalid_feedback_chunk');
  const path = partKey(spec.id, input.index);
  if (op === 'feedback.readChunk') {
    if (item.status !== 'submitted') fail('feedback_upload_incomplete', 409);
    const part = await storage.read(path);
    if (!part) fail('feedback_recording_not_found', 404);
    return { recordingId: spec.id, index: input.index, data: part.body.toString('base64') };
  }
  if (item.status !== 'uploading') fail('feedback_already_submitted', 409);
  const bytes = decode(input.data, Math.min(CHUNK, spec.size - input.index * CHUNK));
  try { await storage.write(path, bytes, 'application/octet-stream'); }
  catch (e) {
    if (!isConflict(e)) throw e;
    const old = await storage.read(path);
    if (!old || !bytes.equals(old.body)) fail('feedback_chunk_conflict', 409);
  }
  if (gone((await readManifest(key))?.item)) {
    await storage.remove(path);
    fail('feedback_gone', 410);
  }
  return { recordingId: spec.id, index: input.index, stored: true };
}
