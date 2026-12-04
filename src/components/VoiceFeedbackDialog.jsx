import { useRef, useState } from 'react';
import ModalDialog from './ModalDialog.jsx';
import VoiceAssistantShare from './VoiceAssistantShare.jsx';

export default function VoiceFeedbackDialog({
  request, reply = null, cardSnapshot, threadId, sessionId = threadId, makeSnapshot, onClose,
  attempts = [], missingAudio = false, contextComplete = true, textOnly = false, busy = false, onBusyChange
}) {
  const operation = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const title = cardSnapshot ? '反馈这张练习卡' : reply ? '反馈这条回复' : '我的反馈';

  function changeBusy(value) {
    operation.current = value;
    setSubmitting(value);
    onBusyChange?.(value);
  }
  function close() {
    if (!operation.current) onClose();
  }
  async function snapshotForReply() {
    const context = await makeSnapshot();
    const last = context?.conversation?.at(-1);
    if (!threadId || !reply?.id || last?.id !== reply.id || last.role !== 'assistant') {
      throw new Error('未找到这条回复的上下文。请关闭后重新选择回复。');
    }
    return { ...context, feedbackTarget: { threadId, replyId: reply.id } };
  }

  return <ModalDialog label={title} onClose={close} className="flex items-end justify-center sm:items-center sm:p-6">
    <div className="flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-t-2xl bg-white shadow-xl sm:max-h-[86dvh] sm:max-w-xl sm:rounded-2xl">
      <header className="flex shrink-0 items-center justify-between gap-4 border-b border-slate-200 px-5 py-3">
        <h2 className="text-lg font-semibold text-slate-900">{title}</h2>
        <button data-modal-close type="button" aria-label="关闭反馈窗口" aria-disabled={submitting}
          onClick={close} className="inline-flex h-11 w-11 items-center justify-center rounded-lg text-slate-600 hover:bg-slate-100 focus-visible:outline-2">
          <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" className="h-5 w-5">
            <path d="m6 6 12 12M18 6 6 18" strokeLinecap="round" />
          </svg>
        </button>
      </header>
      <div className="min-h-0 overflow-y-auto overscroll-contain px-5 py-4 sm:px-6">
        {reply && <blockquote aria-label="所选助手回复" className="mb-4 border-l-2 border-pink-300 pl-3 text-sm text-slate-600">
          <p className="line-clamp-3 whitespace-pre-line break-words">{reply.content}</p>
        </blockquote>}
        {cardSnapshot && <div aria-label="所选练习卡" className="mb-4 border-l-2 border-pink-300 pl-3 text-sm text-slate-600">
          <h3 className="font-medium">{cardSnapshot.practiceCard.title} · 第 {cardSnapshot.practiceCard.step} 步</h3>
          <p>已录 {cardSnapshot.practiceCard.attemptCount} 遍{Number.isInteger(cardSnapshot.practiceCard.markedWords) &&
            ' · 已标记 '+cardSnapshot.practiceCard.markedWords+' 个字'}</p>
          {cardSnapshot.practiceCard.message && <p>{cardSnapshot.practiceCard.message}</p>}
        </div>}
        <VoiceAssistantShare embedded historyOnly={!reply && !cardSnapshot} cardFeedback={Boolean(cardSnapshot)} textOnly={!cardSnapshot && textOnly}
          request={request} sessionId={sessionId} makeSnapshot={cardSnapshot ? () => cardSnapshot : snapshotForReply}
          attempts={textOnly || cardSnapshot ? [] : attempts} missingAudio={!cardSnapshot && missingAudio} contextComplete={Boolean(cardSnapshot) || contextComplete}
          busy={busy} onBusyChange={changeBusy} />
      </div>
    </div>
  </ModalDialog>;
}
