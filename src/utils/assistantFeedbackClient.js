/** Share the submitted feedback snapshot and, if selected, its original recordings. */
const CHUNK = 512 * 1024;

async function digest(blob) {
  const sum = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(sum), n => n.toString(16).padStart(2, '0')).join('');
}

async function encode(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const strings = [];
  for (let i = 0; i < bytes.length; i += 8192) strings.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
  return btoa(strings.join(''));
}

export async function submitAssistantFeedback(call, draft, { onProgress, signal } = {}) {
  const { feedbackId, sessionId, context, rating, text = '', consent } = draft;
  if (consent?.version !== 1 || consent.context !== true || typeof consent.audio !== 'boolean') {
    throw new Error('请先确认本次反馈会保留对话、分析和自评。');
  }
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new Error('请选择 1 至 5 分。');
  if (!context || typeof context !== 'object' || typeof text !== 'string' || text.length > 4000) throw new Error('请检查反馈内容。');
  const serialized = JSON.stringify(context);
  if (new Blob([serialized]).size > 4 * 1024 * 1024 || new Blob([JSON.stringify(serialized)]).size > 5.5 * 1024 * 1024) {
    throw new Error('本次完整上下文超过可提交大小（正文最多 4 MiB）。可以改选较早的一条回复，预览后重新提交。');
  }
  const sources = consent.audio ? draft.recordings : [];
  if (!Array.isArray(sources) || sources.length > 64 || sources.some(r => !r?.blob?.size || typeof r.blob.arrayBuffer !== 'function')) {
    throw new Error('原始录音不可用，请检查录音或选择仅分享文字与分析。');
  }
  const totalBytes = sources.reduce((n, r) => n + r.blob.size, 0);
  if (totalBytes > 64 * 1024 * 1024) throw new Error('本次原始录音超过 64 MiB，完整反馈尚未提交。');
  const check = () => { if (signal?.aborted) throw new DOMException('反馈已中止', 'AbortError'); };
  const recordings = [];
  for (const { id, label, blob } of sources) {
    check();
    recordings.push({ id, label: label || '', size: blob.size, mime: blob.type || 'application/octet-stream', sha256: await digest(blob) });
  }
  check();
  const begin = await call('feedback.begin', { feedbackId, sessionId, context, rating, text, consent, recordings });
  if (begin.status === 'submitted') return begin;
  let uploadedBytes = 0;
  onProgress?.({ uploadedBytes, totalBytes });
  for (const { id, blob } of sources) {
    for (let offset = 0; offset < blob.size; offset += CHUNK) {
      check();
      const slice = blob.slice(offset, offset + CHUNK);
      const data = await encode(slice);
      check();
      await call('feedback.chunk', { feedbackId, recordingId: id, index: offset / CHUNK, data });
      uploadedBytes += slice.size;
      onProgress?.({ uploadedBytes, totalBytes });
    }
  }
  check();
  return call('feedback.submit', { feedbackId });
}
