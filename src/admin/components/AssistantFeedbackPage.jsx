import { useCallback, useEffect, useRef, useState } from 'react';
import { useAWSClients } from '../contexts/AWSClientContext';
import { adminFeedbackRequest } from '../services/assistantFeedback';
import PreReleaseBadge from '../../components/PreReleaseBadge';

function FeedbackInbox({ client }) {
  const [items, setItems] = useState([]);
  const [cursor, setCursor] = useState(null);
  const [selection, setSelection] = useState(null);
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const request = useRef(null);

  const load = useCallback(async (after = null) => {
    request.current?.abort();
    const pending = new AbortController();
    request.current = pending;
    setBusy(true); setError(''); setNotice(''); setSelection(null); setReply('');
    if (!after) { setItems([]); setCursor(null); }
    try {
      const page = await adminFeedbackRequest(client, { op: 'list', cursor: after }, pending.signal);
      if (pending.signal.aborted) return;
      setItems(prev => after ? [...prev, ...page.items] : page.items);
      setCursor(page.nextCursor);
    } catch (err) { if (!pending.signal.aborted) setError(err.message); }
    finally { if (!pending.signal.aborted) setBusy(false); }
  }, [client]);

  useEffect(() => {
    load();
    return () => request.current?.abort();
  }, [load]);

  async function publish(event) {
    event.preventDefault();
    if (!selection || !reply.trim() || busy) return;
    const pending = new AbortController();
    request.current = pending;
    setBusy(true); setNotice(''); setError('');
    try {
      const result = await adminFeedbackRequest(client, { op: 'reply', key: selection, text: reply.trim() }, pending.signal);
      if (pending.signal.aborted) return;
      setItems(prev => prev.map(item => item.key === selection ? { ...item, teamReply: result.teamReply } : item));
      setSelection(null); setReply(''); setNotice('团队回复已发布，提交者可以在反馈历史中查看。');
    } catch (err) { if (!pending.signal.aborted) setError(err.message); }
    finally { if (!pending.signal.aborted) setBusy(false); }
  }
  return <main className="space-y-4 text-gray-100">
    <h1 className="text-2xl font-bold">练声助手反馈<PreReleaseBadge /></h1>
    <button disabled={busy} onClick={() => load()} className="rounded border px-3 py-1">刷新反馈</button>
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {busy && <p role="status">正在处理…</p>}
    {!busy && !error && !items.length && <p>{cursor ? '本页没有可显示的反馈。' : '暂时没有已提交的反馈。'}</p>}
    <ul className="space-y-3">{items.map(item => <li key={item.key} className="space-y-2 rounded border border-gray-700 p-4">
      <div><time>{new Date(item.submittedAt).toLocaleString()}</time> · {item.ratingScale === 'three-choice-v1'
        ? ({ 5: '好评', 3: '中评', 1: '差评' }[item.rating] || item.rating) : item.rating + '/5'}</div>
      {item.practiceCard && <PracticeCardDetails card={item.practiceCard} />}
      <p className="whitespace-pre-wrap">{item.text || '未填写文字反馈'}</p>
      {item.teamReply ? <p className="whitespace-pre-wrap">团队回复：{item.teamReply.text}</p>
        : selection === item.key ? <form onSubmit={publish} className="space-y-2">
          <label className="block">团队回复<textarea autoFocus required maxLength={2000} disabled={busy}
            value={reply} onChange={e => setReply(e.target.value)} className="block w-full rounded bg-gray-800 p-2" /></label>
          <button disabled={busy || !reply.trim()} className="rounded bg-purple-600 px-3 py-1">发布给提交者</button>
          <button type="button" disabled={busy} onClick={() => { setSelection(null); setReply(''); }} className="ml-3">取消</button>
        </form> : <button disabled={busy} onClick={() => { setSelection(item.key); setReply(''); }} className="text-purple-300 underline">撰写回复</button>}
    </li>)}</ul>
    {cursor && <button disabled={busy} onClick={() => load(cursor)} className="rounded border px-3 py-1">加载下一页</button>}
  </main>;
}

const practiceStatuses = { idle: '待开始', recording: '录制中', analyzing: '分析中', analyzed: '已分析',
  low_quality: '测量质量不足', failed: '处理失败', practicing: '练习中' };
const alignmentStatuses = { candidate: '自动候选', partial: '部分字界可定位', manual: '手动标记', unavailable: '需手动校准' };
const practiceStages = { capture: '采集声音', review: '回听测量', 'boundary-editor': '校准字界', breathing: '呼吸练习' };

/** 显示提交者选中的练习卡及反馈时的状态。普通对话反馈沿用原有布局。 */
function PracticeCardDetails({ card }) {
  const rows = [
    ['所在环节', practiceStages[card.stage]], ['状态', practiceStatuses[card.status]],
    ['步骤', card.step], ['录音遍数', card.attemptCount], ['练习项目', card.exerciseId], ['语料', card.materialId],
    ['分析版本', card.algorithmVersion], ['字界', alignmentStatuses[card.alignmentStatus]],
    ['候选分界数', card.candidateBoundaryCount], ['语料所需分界数', card.expectedBoundaryCount],
    ['选中第几个字', card.selectedWord], ['已标记字数', card.markedWords],
    ['卡片提示', card.message],
  ].filter(([, value]) => typeof value === 'string' || typeof value === 'number');
  return <details className="rounded border border-gray-700 p-2">
    <summary className="cursor-pointer">练习卡 · {card.title}</summary>
    <dl className="mt-2 space-y-1 text-sm">{rows.map(([label, value]) =>
      <div className="flex gap-2" key={label}><dt className="shrink-0 text-gray-400">{label}</dt>
        <dd className="whitespace-pre-wrap break-words">{value}</dd></div>)}</dl>
  </details>;
}

export default function AssistantFeedbackPage() {
  const { clients, adminInfo } = useAWSClients();
  return <FeedbackInbox key={adminInfo?.arn} client={clients.sts} />;
}
