// History contains model turns only. The timeline can also contain recordings, receipts and local cards.
const countIn = (n, length) => Number.isSafeInteger(n) && n >= 0 && n <= length;
const accountWrite = /^(events\.record|plan\.(create|update|delete)|session\.(save|clear))$/;

/** Identify the last model reply and the exact local prefix that may be retained. */
export function lastVoiceTurn(conversation, history, checkpoint, audit) {
  const index = conversation.findLastIndex(row => row.role === 'assistant' && !row.receipt && row.model !== '本机练习记录');
  if (index < 0) return null;
  const answer = conversation[index];
  const blocked = { id:answer.id, reason:'这条旧回复缺少可核对的回滚记录。' };
  const historyStart = history.length - 2;
  const question = history[historyStart], reply = history[historyStart + 1];
  if (question?.role !== 'user' || reply?.role !== 'assistant' || reply.content !== answer.content) return blocked;
  if (historyStart < (checkpoint?.coveredMessages || 0)) {
    return { id:answer.id, reason:'这轮已纳入上下文摘要，回滚只能到摘要边界。' };
  }
  const hasQuestion = answer.intent !== 'exercise_recommendation';
  if (hasQuestion && (conversation[index-1]?.role !== 'user' || conversation[index-1].content !== question.content)) return blocked;
  let marker = answer.rollback;
  if (marker) {
    if (marker.historyStart !== historyStart || !countIn(marker.auditStart,audit.length)) return blocked;
  } else {
    // Older releases retained paired request/result receipts but had no explicit rollback marker.
    // Match by request ID as well as message so a retry or prior identical question isn't mistaken for this turn.
    const end = answer.boundary?.auditEnd;
    let auditStart = 0;
    if (audit.length) {
      if (!countIn(end,audit.length)) return blocked;
      const prefix = audit.slice(0,end);
      const result = prefix.findLast(entry => entry.name === 'assistant.chat.result');
      if (!result?.data?.requestId || result.data.result?.reply !== answer.content) return blocked;
      auditStart = prefix.findLastIndex(entry => entry.name === 'assistant.chat.request' &&
        entry.data?.requestId === result.data.requestId && entry.data.message === question.content);
      if (auditStart < 0) return blocked;
    }
    marker = { historyStart, auditStart };
  }
  // 卡片也能发起提问。新旧对话统一从已核对的模型历史恢复原问题，快捷推荐单独保留输入框草稿。
  if (hasQuestion) marker = { ...marker, draft:question.content };
  return { id:answer.id, conversationStart:index - Number(hasQuestion), marker };
}

/** Restore local context from the retained prefix. The quota and the authoritative account state stay live. */
export function restoreVoiceTurn(target, {conversation, history, attempts, audit, drafts, draft}) {
  const {marker} = target;
  const retainedAudit = audit.slice(0,marker.auditStart);
  const recorded = new Map(), eventRequests = new Set();
  for (const entry of retainedAudit) {
    if (entry.name.startsWith('audio.') && entry.data?.id) recorded.set(entry.data.id,entry.data);
    if (entry.name === 'events.record' && entry.data?.input?.requestId) eventRequests.add(entry.data.input.requestId);
  }
  const before = countIn(marker.attemptCount,attempts.length)
    ? attempts.slice(0,marker.attemptCount) : attempts.filter(row => recorded.has(row.id));
  const restoredAttempts = before.map(row => {
    const saved = recorded.get(row.id);
    if (!saved) return row;
    const restored = {...saved,...(row.blob ? {blob:row.blob} : {})};
    return restored.status === 'analyzing'
      ? {...restored,status:'interrupted',error:'这次处理已中断，请重新录制。'} : restored;
  });
  const keptDrafts = countIn(marker.draftCount,drafts.size) ? [...drafts].slice(0,marker.draftCount)
    : [...drafts].filter(([,entry]) => eventRequests.has(entry.payload?.requestId));
  const wrote = audit.slice(marker.auditStart).some(entry => accountWrite.test(entry.name));
  return {
    conversation:conversation.slice(0,target.conversationStart), history:history.slice(0,marker.historyStart),
    audit:retainedAudit, attempts:restoredAttempts, drafts:new Map(keptDrafts), draft:draft || marker.draft || '',
    view:wrote ? '' : marker.view || '', flow:wrote ? null : marker.flow || null,
    skillAfterId:wrote ? '' : marker.skillAfterId || '',
  };
}
