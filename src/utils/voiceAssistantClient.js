import { authenticatedPost, getPostIdToken, requestPracticeCoach } from '../api.js';
import { assistantProgressLabels } from '../../lambda-functions/gemini-proxy/assistantProgressStages.mjs';

import { makeAttachmentForm, trustedAttachmentEndpoint } from './voiceChatAttachments.js';

export { assistantProgressLabels };

const messages = {
  assistant_attachment_limit: '附件大小、数量、像素或时长超出上限，请缩小附件再试。',
  assistant_attachment_invalid: '附件内容无法读取，或与文件格式不符。',
  assistant_attachment_type: '不支持此文件格式，请重新选择。',
  assistant_attachment_model: '所选模型无法处理这一类附件，请切换模型。',
  assistant_attachment_provider_limit: '附件超过所选模型的容量，请缩小文件或切换模型。',
  recommendation_history_unavailable: '暂时读不到近期声音记录。请重试推荐。',
  recommendation_incomplete: '模型未能选出有测量依据的练习卡。可以重试推荐。',
  assistant_compaction_failed: '整理较早对话时未能生成摘要。原对话已保留，可以重试。',
  assistant_request_too_large: '这段历史超过单次传输容量。原对话已保留，可另开对话继续。',
  assistant_context_limit: '这次请求及工具资料超出 200K 上下文。请缩小查询范围后重试。',
  assistant_context_count_failed: '核对上下文长度时超时。原对话已保留，可以重试。',
  assistant_timeout: '助手等待超时。可以用同一条消息重试。',
  provider_timeout: '所选模型响应超时。你可以重试这条消息，也可以切换模型再发送。'
};

async function send(body, owner, transfer) {
  if (!owner) throw new Error('请先登录，再访问个人练习。');
  let result;
  try {
    if (transfer && body.mode === 'voice_assistant') {
      const endpoint = trustedAttachmentEndpoint(transfer.endpoint);
      if (!endpoint) throw Error('附件发送通道不可用，请刷新后重试。');
      const token = await getPostIdToken('/attachments', owner);
      const timed = new AbortController();
      const abort = () => timed.abort();
      transfer.signal?.addEventListener('abort', abort, { once: true });
      const timer = setTimeout(abort, 135000);
      try {
        transfer.signal?.throwIfAborted();
        const response = await fetch(endpoint, { method:'POST', redirect:'error', credentials:'omit', cache:'no-store',
          referrerPolicy:'no-referrer', signal:timed.signal, headers:{ Authorization:'Bearer ' + token },
          body:makeAttachmentForm(body, transfer.files) });
        result = await response.json();
        if (!response.ok && !result?.error) throw Error('附件发送失败，请稍后再试。');
      } catch (err) {
        if (timed.signal.aborted) throw Error('附件请求已中止或超时。');
        if (err instanceof TypeError || err instanceof SyntaxError) throw Error('附件通道连接失败，请稍后重试。');
        throw err;
      } finally {
        clearTimeout(timer);
        transfer.signal?.removeEventListener('abort', abort);
      }
    } else {
      result = await authenticatedPost('/gemini-proxy', body, owner);
    }
  } catch (error) {
    if (messages[error.code]) error.message = messages[error.code];
    throw error;
  }
  if (!result || result.success === false || result.error) {
    const code = typeof result?.error === 'string' && /^[a-z0-9_]{1,64}$/.test(result.error) ? result.error : 'assistant_request_failed';
    const error = new Error(messages[code] || '无法完成本次请求。');
    error.code = code;
    if (body.mode === 'voice_assistant' && result?.checkpoint) Object.defineProperty(error, 'checkpoint', {value:result.checkpoint});
    throw error;
  }
  return result;
}

export function assistantRequest(op, input = {}, owner) {
  return send({ mode: 'assistant_action', op, input }, owner);
}

/**
 * Poll only a read operation for this particular in-flight request. A new network attempt has a fresh
 * progressId while retaining its existing billing requestId. Failed progress reads cannot repeat the turn.
 */
export async function withAssistantProgress(payload, owner, onProgress, post = send) {
  if(!onProgress || !payload.requestId) return post(payload,owner);
  const progressId=crypto.randomUUID();
  let completed=false, timer, previous='';
  async function poll() {
    try {
      const result=await post({mode:'assistant_action',op:'turn.progress',
        input:{requestId:payload.requestId,progressId}},owner);
      if(!completed && Array.isArray(result?.stages)) {
        const stages=result.stages.filter(stage=>Object.hasOwn(assistantProgressLabels,stage));
        const signature=stages.join('|');
        if(stages.length && signature!==previous) {
          previous=signature;
          onProgress(stages);
        }
      }
    } catch { /* The chat response is independent of its progress display. */ }
    if(!completed) timer=setTimeout(poll,1000);
  }
  timer=setTimeout(poll,600);
  try { return await post({...payload,progressId},owner); }
  finally { completed=true; clearTimeout(timer); }
}

export async function assistantChat(payload, owner, {onCheckpoint,onProgress,attachments,attachmentEndpoint,signal} = {}) {
  const history = payload.history || [];
  const transfer = attachments?.length ? {files:attachments, endpoint:attachmentEndpoint, signal} : null;
  // 只有本轮助手调用使用 multipart；单独轮询进度时只发送进度标识。
  const post = transfer ? (body, who) => send(body, who, transfer) : send;
  const original = payload.checkpoint?.coveredMessages || 0;
  let checkpoint = payload.checkpoint;
  // A service timeout may arrive after the provider finished a valid summary. Resume only when the prefix advanced.
  for (let attempt = 0; ; attempt++) {
    const before = checkpoint?.coveredMessages || 0;
    try {
      return await withAssistantProgress({...payload, mode:'voice_assistant', history:history.slice(before-original),
        ...(checkpoint ? {checkpoint} : {})}, owner, onProgress, post);
    } catch (error) {
      const next = error.checkpoint;
      if (!next || next.version !== 1 || !Number.isSafeInteger(next.coveredMessages) ||
          next.coveredMessages <= before || next.coveredMessages > original + history.length ||
          typeof next.summary !== 'string' || !next.summary.trim() || next.summary.length > 12000) throw error;
      checkpoint = next;
      onCheckpoint?.(next);
      if (attempt >= 2 || !['provider_timeout','assistant_timeout','assistant_context_count_failed','assistant_compaction_failed','assistant_unavailable'].includes(error.code)) throw error;
    }
  }
}

export function getAssistantCatalog(owner) {
  if (!owner) throw new Error('请先登录，再查看可用模型。');
  return requestPracticeCoach({ mode: 'practice_coach_catalog' }, owner);
}
