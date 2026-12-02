import { useEffect, useRef, useState } from 'react';
import { submitAssistantFeedback } from '../utils/assistantFeedbackClient.js';

const buttonStyle = 'rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-800 hover:bg-gray-50 disabled:opacity-50';
const fieldStyle = 'block w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-gray-900';

function snapshotContext(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') throw new Error('当前会话没有可提交的练习上下文。');
  const json = JSON.stringify(snapshot, (_, value) => {
    if (value instanceof Blob || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
      throw new Error('练习摘要中意外包含了原始文件，请重新打开反馈。');
    }
    return value;
  });
  return JSON.parse(json);
}

const feedbackStatus = { submitted: '已提交', uploading: '待完成上传' };

function FeedbackForm({
  request, sessionId, makeSnapshot, attempts = [], missingAudio = false, contextComplete = true,
  busy = false, onBusyChange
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
  const locked = busy || working;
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
    <section aria-label="产品反馈" className="space-y-4 rounded-2xl border border-gray-200 bg-white p-4 sm:p-6">
      <h2 className="text-lg font-semibold">你觉得这次练声助手做得怎么样？</h2>
      {sessionId ? <form onSubmit={prepare} className="space-y-3">
        <p className="text-sm text-gray-600">开发团队用你选定的内容复查这次建议。反馈默认保留 90 天，可随时在「我的反馈」中撤回。授权范围仅限产品质量评估。</p>
        {!contextComplete && <p role="status" className="text-sm text-amber-800">这轮较早的对话或测量详情已不在本机。请从新一轮提交完整反馈。</p>}
        <fieldset disabled={locked || Boolean(draft) || !contextComplete} className="min-w-0 space-y-3">
          <label className="block text-sm">本轮反馈对你有多大帮助？
            <select required className={fieldStyle} value={rating} onChange={event => setRating(event.target.value)}>
              <option value="">选择评分</option>
              {['没有帮助', '帮助较少', '有些帮助', '很有帮助', '非常有帮助'].map((title, index) =>
                <option key={title} value={index + 1}>{index + 1} · {title}</option>)}
            </select>
          </label>
          <label className="block text-sm">哪条建议有用，或者哪里判断错了？（选填）
            <textarea rows={2} maxLength={4000} className={fieldStyle} value={text} onChange={event => setText(event.target.value)} />
          </label>
          {allAudioPresent ? <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={audio} onChange={event => setAudio(event.target.checked)} />
            附上这轮全部 {attempts.length} 段原始录音，供开发团队复听
          </label> : <p className="text-sm text-gray-600">{missingAudio || attempts.length ?
            '本机没有保留完整的原始录音集，可以提交对话和测量摘要。' : '这轮没有可附加的原始录音。'}</p>}
          {!draft && <button type="submit" className={buttonStyle} disabled={!rating}>预览提交内容</button>}
        </fieldset>
      </form> : <p className="text-sm text-gray-600">完成一轮练习后，可以在这里提交带上下文的反馈。</p>}

      {draft && <div className="space-y-3 rounded-lg bg-indigo-50 p-3">
        <h3 className="font-medium">确认提交给开发团队的内容</h3>
        <p className="text-sm">评分 {draft.rating} / 5。附带本轮对话、练习上下文与测量数据，以及 {draft.recordings.length} 段原始录音。</p>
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
      <div className="space-y-2 border-t border-gray-200 pt-3">
        <button className={buttonStyle} type="button" disabled={locked} onClick={() => run(() => list(null))}>
          {history ? '刷新我的反馈' : '查看我的反馈'}</button>
        {history && !history.length && <p className="text-sm text-gray-600">当前没有已提交的反馈。</p>}
        {history?.length > 0 && <ul className="space-y-2">{history.map(row => <li key={row.feedbackId}
          className="space-y-2 rounded-lg bg-gray-50 p-3 text-sm">
          <p>{row.createdAt ? new Date(row.createdAt).toLocaleString() + ' · ' : ''}
            {feedbackStatus[row.status] || '反馈记录'}{row.rating ? ' · ' + row.rating + ' / 5' : ''}</p>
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
