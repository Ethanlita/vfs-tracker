import { authenticatedPost, requestPracticeCoach } from '../api.js';

async function send(body, owner) {
  if (!owner) throw new Error('请先登录，再访问个人练习。');
  let result;
  try {
    result = await authenticatedPost('/gemini-proxy', body, owner);
  } catch (error) {
    const messages = {
      assistant_compaction_failed: '整理较早对话时未能生成摘要。原对话已保留，可以重试。',
      assistant_request_too_large: '这段历史超过单次传输容量。原对话已保留，可另开对话继续。',
      assistant_context_limit: '这次请求及工具资料超出 200K 上下文。请缩小查询范围后重试。',
      assistant_timeout: '助手等待超时。可以用同一条消息重试。'
    };
    if (messages[error.code]) error.message = messages[error.code];
    throw error;
  }
  if (!result || result.success === false || result.error) {
    const error = new Error('无法完成本次请求。');
    error.code = result?.error || 'assistant_request_failed';
    throw error;
  }
  return result;
}

export function assistantRequest(op, input = {}, owner) {
  return send({ mode: 'assistant_action', op, input }, owner);
}

export function assistantChat(payload, owner) {
  return send({ ...payload, mode: 'voice_assistant' }, owner);
}

export function getAssistantCatalog(owner) {
  if (!owner) throw new Error('请先登录，再查看可用模型。');
  return requestPracticeCoach({ mode: 'practice_coach_catalog' }, owner);
}
