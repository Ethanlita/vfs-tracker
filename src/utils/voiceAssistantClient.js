import { authenticatedPost, requestPracticeCoach } from '../api.js';

async function send(body, owner) {
  if (!owner) throw new Error('请先登录，再访问个人练习。');
  const result = await authenticatedPost('/gemini-proxy', body, owner);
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
