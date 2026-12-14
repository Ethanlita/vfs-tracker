import { useEffect, useRef, useState } from 'react';
import { submitAssistantFeedback } from '../utils/assistantFeedbackClient.js';

const buttonStyle = 'rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-800 hover:bg-gray-50 disabled:opacity-50';
const fieldStyle = 'block w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-gray-900';

/**
 * 生成预览和提交共用的反馈副本，保留当前练习的本机编辑数据。
 * @param {object} snapshot 截至所选回复的上下文或单张练习卡摘要
 * @returns {object} 已去除模型原始时间戳的反馈内容
 */
function snapshotContext(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') throw new Error('当前会话没有可提交的练习上下文。');
  const json = JSON.stringify(snapshot, (key, value) => {
    // 录音摘要和历次分析日志都可能含有两套原始时钟，附上录音也不改变它们的本机用途。
    if (key === 'modelTimes') return undefined;
    if (value instanceof Blob || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
      throw new Error('练习摘要中意外包含了原始文件，请重新打开反馈。');
    }
    return value;
  });
  return JSON.parse(json);
}

const feedbackStatus = { submitted: '已提交', uploading: '待完成上传' };
const ratingChoices = [[5, '太好了'], [3, '还可以'], [1, '不太行/出错了']];
const ratingLabels = new Map(ratingChoices);

function ratingText(row) {
  if (!row.rating) return '';
  return row.ratingScale === 'three-choice-v1'
    ? ratingLabels.get(row.rating) || String(row.rating)
    : row.rating + ' / 5';
}

function FeedbackForm({
  request, sessionId, makeSnapshot, attempts = [], missingAudio = false, contextComplete = true,
  busy = false, onBusyChange, embedded = false, historyOnly = false, textOnly = false, cardFeedback = false
}) {
  const [rating, setRating] = useState('');
  const [text, setText] = useState('');
  const [audio, setAudio] = useState(false);
  const [consent, setConsent] = useState(false);
  const [draft, setDraft] = useState(null);
  const [working, setWorking] = useState(false);
  const [progress, setProgress] = useState('');
  const [notice, setNotice] = useState('');
  const [receipt, setReceipt] = useState('');
  const [history, setHistory] = useState(null);
  const [cursor, setCursor] = useState(null);
  const [removing, setRemoving] = useState(null);
  const mounted = useRef(false), operation = useRef(false);
  const busyListener = useRef(onBusyChange);
  useEffect(() => { busyListener.current = onBusyChange; }, [onBusyChange]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (operation.current) busyListener.current?.(false);
    };
  }, []);
  const [loadingHistory, setLoadingHistory] = useState(historyOnly);
  useEffect(() => {
    if (!historyOnly) return;
    let active = true;
    setLoadingHistory(true);
    setNotice('');
    Promise.resolve().then(() => request('feedback.list', {})).then(result => {
      if (!active) return;
      setHistory(result.items);
      setCursor(result.nextCursor || null);
    }).catch(error => {
      if (active) setNotice(error?.message || '未能读取反馈，请重试。');
    }).finally(() => { if (active) setLoadingHistory(false); });
    return () => { active = false; };
  }, [historyOnly, request]);
  const locked = busy || working || loadingHistory;
  const allAudioPresent = Boolean(attempts.length) && !missingAudio &&
    attempts.every(attempt => attempt.blob instanceof Blob && attempt.blob.size > 0);

  async function run(task) {
    if (busy || operation.current) return;
    operation.current = true;
    setWorking(true);
    setNotice('');
    setProgress('');
    busyListener.current?.(true);
    try {
      await task();
    } catch (error) {
      if (mounted.current) setNotice(error?.message || '操作失败，请稍后重试。');
    } finally {
      operation.current = false;
      if (mounted.current) { setWorking(false); busyListener.current?.(false); }
    }
  }
  function prepare(event) {
    event.preventDefault();
    if (locked || draft || !sessionId || !contextComplete || !rating) return;
    return run(async () => {
      if (audio && !allAudioPresent) throw new Error('部分原始录音已不在本机。请改为仅提交练习摘要。');
      const context = snapshotContext(await makeSnapshot());
      context.ratingScale = 'three-choice-v1';
      if (!mounted.current) return;
      const recordings = audio ? attempts.map(({ id, blob, materialId }) => ({ id, blob, label: materialId || id })) : [];
      setDraft({ feedbackId: crypto.randomUUID(), sessionId, rating: Number(rating), text, context, recordings,
        consent: { context: true, audio, version: 1 } });
      setConsent(false);
      setReceipt('');
      setProgress('');
    });
  }
  async function list(nextCursor) {
    const result = await request('feedback.list', nextCursor ? { cursor: nextCursor } : {});
    if (!mounted.current) return;
    setHistory(previous => {
      const existing = nextCursor ? previous || [] : [];
      const ids = new Set(existing.map(row => row.feedbackId));
      return [...existing, ...result.items.filter(row => !ids.has(row.feedbackId))];
    });
    setCursor(result.nextCursor || null);
  }
  function send() {
    if (!draft || !consent) return;
    return run(async () => {
      setProgress('正在提交反馈…');
      const result = await submitAssistantFeedback(request, draft, {
        onProgress: update => {
          if (!mounted.current) return;
          if (typeof update === 'string') setProgress(update);
          else if (Number.isFinite(update?.uploadedBytes) && Number.isFinite(update?.totalBytes))
            setProgress('已上传 ' + Math.ceil(update.uploadedBytes / 1024) + ' / ' + Math.ceil(update.totalBytes / 1024) + ' KB');
        }
      });
      if (!mounted.current) return;
      setReceipt(result?.feedbackId || draft.feedbackId);
      setProgress('');
      setDraft(null);
      setRating('');
      setText('');
      setAudio(false);
      setConsent(false);
      setHistory(null);
      setCursor(null);
    });
  }
  function withdraw(feedbackId) {
    return run(async () => {
      await request('feedback.delete', { feedbackId });
      if (!mounted.current) return;
      setRemoving(null);
      setHistory(previous => previous?.filter(item => item.feedbackId !== feedbackId) || []);
      if (receipt === feedbackId) setReceipt('');
      setNotice('已撤回本次反馈。');
    });
  }

  return (
    <section aria-label="产品反馈" className={embedded ? "space-y-4" : "space-y-4 rounded-2xl border border-gray-200 bg-white p-4 sm:p-6"}>
      {!embedded && <h2 className="text-lg font-semibold">你觉得这次练声助手做得怎么样？</h2>}
      {!historyOnly && (sessionId ? <form onSubmit={prepare} className="space-y-3">
        <p className="text-sm text-gray-600">{cardFeedback ? '此反馈只附这张卡的步骤、分析状态和界面提示，不附原始录音或对话。' : '开发团队用你选定的内容复查这次建议。'}反馈默认保留 90 天，可随时在「我的反馈」中撤回。授权范围仅限产品质量评估。</p>
        {textOnly && <p className="text-sm text-gray-600">本条反馈仅附截至所选回复的对话文字。你可以在提交前预览。</p>}
        {!contextComplete && <p role="status" className="text-sm text-amber-800">这轮较早的对话或测量详情已不在本机。请从新一轮提交完整反馈。</p>}
        <fieldset disabled={locked || Boolean(draft) || !contextComplete} className="min-w-0 space-y-3">
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">{cardFeedback ? '这张练习卡用起来怎么样？' : '这条回复怎么样？'}</legend>
            <div className="flex flex-wrap gap-2">
              {ratingChoices.map(([value, label]) => <label key={value}
                className="cursor-pointer rounded-full border border-slate-300 px-3 py-2 text-sm has-[:checked]:border-pink-600 has-[:checked]:bg-pink-50 has-[:checked]:text-pink-800 has-[:focus-visible]:ring-2">
                <input className="sr-only" name="reply-rating" required type="radio"
                  checked={rating === value} onChange={() => setRating(value)} value={value} />
                {label}
              </label>)}
            </div>
          </fieldset>
          <label className="block text-sm">{cardFeedback ? '哪一步遇到了问题，或者特别有用？（选填）' : '哪条建议有用，或者哪里判断错了？（选填）'}
            <textarea rows={2} maxLength={4000} className={fieldStyle} value={text} onChange={event => setText(event.target.value)} />
          </label>
          {!cardFeedback && (allAudioPresent ? <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={audio} onChange={event => setAudio(event.target.checked)} />
            附上这轮全部 {attempts.length} 段原始录音，供开发团队复听
          </label> : <p className="text-sm text-gray-600">{missingAudio || attempts.length ?
            '本机没有保留完整的原始录音集，可以提交对话和测量摘要。' : '这轮没有可附加的原始录音。'}</p>)}
          {!draft && <button type="submit" className={buttonStyle} disabled={!rating}>预览提交内容</button>}
        </fieldset>
      </form> : <p className="text-sm text-gray-600">完成一轮练习后，可以在这里提交带上下文的反馈。</p>)}

      {draft && <div className="space-y-3 rounded-lg bg-indigo-50 p-3">
        <h3 className="font-medium">确认提交给开发团队的内容</h3>
        <p className="text-sm">评价「{ratingLabels.get(draft.rating)}」。{cardFeedback ? '附带本次打开反馈时的练习卡摘要。' : textOnly ? '附带截至所选回复的对话文字。' : '附带本轮对话、练习上下文与测量数据，以及 ' + draft.recordings.length + ' 段原始录音。'}</p>
        {draft.text && <p className="whitespace-pre-wrap text-sm">{draft.text}</p>}
        <details><summary className="cursor-pointer text-sm font-medium">查看本次完整上下文</summary>
          <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-white p-2 text-xs">
            {JSON.stringify(draft.context, null, 2)}</pre>
        </details>
        {draft.recordings.length > 0 && <details><summary className="cursor-pointer text-sm font-medium">查看录音清单</summary>
          <ul className="mt-2 space-y-1 text-sm">{draft.recordings.map((recording, i) => <li key={recording.id}>
            {i + 1}. {recording.label} · {Math.ceil(recording.blob.size / 1024)} KB
          </li>)}</ul></details>}
        <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={consent} disabled={locked}
          onChange={event => setConsent(event.target.checked)} />我同意提交上面列出的完整内容，供开发团队评估练声助手。</label>
        <div className="flex flex-wrap gap-2">
          <button className="btn-primary" type="button" disabled={locked || !consent} onClick={send}>确认提交反馈</button>
          <button className={buttonStyle} type="button" disabled={locked} onClick={() => {
            setDraft(null); setConsent(false); setProgress(''); setNotice('');
          }}>返回编辑</button>
        </div>
      </div>}
      {working && progress && <p role="status" className="text-sm">{progress}</p>}
      {receipt && <p role="status" className="break-all text-sm text-green-800">反馈已提交。回执 {receipt}</p>}
      <div className={historyOnly ? "space-y-3" : "space-y-2 border-t border-gray-200 pt-3"}>
        {loadingHistory && <p role="status" className="text-sm text-gray-600">正在读取你的反馈…</p>}
        <button className={buttonStyle} type="button" disabled={locked} onClick={() => run(() => list(null))}>
          {historyOnly || history ? '刷新我的反馈' : '查看我的反馈'}</button>
        {history && !history.length && <p className="text-sm text-gray-600">当前没有已提交的反馈。</p>}
        {history?.length > 0 && <ul className="space-y-2">{history.map(row => <li key={row.feedbackId}
          className="space-y-2 rounded-lg bg-gray-50 p-3 text-sm">
          <p>{row.createdAt ? new Date(row.createdAt).toLocaleString() + ' · ' : ''}
            {feedbackStatus[row.status] || '反馈记录'}{row.rating ? ' · ' + ratingText(row) : ''}</p>
          {row.text && <p className="whitespace-pre-wrap break-words">{row.text}</p>}
          {row.teamReply?.text && <div className="rounded-lg border-l-2 border-pink-300 bg-white px-3 py-2">
            <h3 className="font-medium">团队回复</h3>
            <p className="whitespace-pre-wrap break-words">{row.teamReply.text}</p>
            {row.teamReply.createdAt && <time className="text-xs text-slate-500" dateTime={row.teamReply.createdAt}>
              {new Date(row.teamReply.createdAt).toLocaleString()}
            </time>}
          </div>}
          <p className="break-all text-xs text-gray-600">{row.feedbackId}</p>
          {row.status !== 'withdrawn' && <button type="button" className={buttonStyle} disabled={locked}
            onClick={() => setRemoving(row.feedbackId)}>撤回这条反馈</button>}
          {removing === row.feedbackId && <div className="flex flex-wrap items-center gap-2">
            <span>确认撤回这条反馈和附带的录音？</span>
            <button type="button" className={buttonStyle} disabled={locked} onClick={() => withdraw(row.feedbackId)}>确认撤回</button>
            <button type="button" className={buttonStyle} disabled={locked} onClick={() => setRemoving(null)}>取消</button>
          </div>}
        </li>)}</ul>}
        {cursor && <button className={buttonStyle} type="button" disabled={locked} onClick={() => run(() => list(cursor))}>加载更多反馈</button>}
      </div>
      {notice && <p role="status" className="text-sm text-indigo-800">{notice}</p>}
    </section>
  );
}

export default function VoiceAssistantShare(props) {
  return <FeedbackForm key={props.sessionId || 'history'} {...props} />;
}
