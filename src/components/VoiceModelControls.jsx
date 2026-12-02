import { useEffect, useId, useRef, useState } from 'react';

const sortByLabel = new Intl.Collator('en', { sensitivity: 'base' });
const localTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
});

function QuotaRing({ quota }) {
  const [state, setState] = useState('closed');
  const box = useRef(null);
  const detailId = useId();
  const isOpen = state !== 'closed';
  const { limit, remaining } = quota;
  const used = quota.used ?? Math.max(0, limit - remaining);
  const percent = limit > 0 ? Math.min(100, Math.max(0, 100 * remaining / limit)) : 0;
  const resetAt = quota.nextResetAt ? Date.parse(quota.nextResetAt) : NaN;
  const summary = `额度详情，剩余 ${remaining} / ${limit} 点`;

  useEffect(() => {
    if (!isOpen) return;
    const dismiss = event => {
      if (!box.current?.contains(event.target)) setState('closed');
    };
    const escape = event => {
      if (event.key === 'Escape') setState('closed');
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', escape);
    };
  }, [isOpen]);

  const preview = () => setState(current => current === 'closed' ? 'preview' : current);
  return <div ref={box} className="relative inline-flex shrink-0"
    onPointerEnter={event => { if (event.pointerType !== 'touch') preview(); }}
    onPointerLeave={() => setState(current => current === 'preview' && !box.current?.contains(document.activeElement) ? 'closed' : current)}
    onFocus={preview}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setState('closed'); }}>
    <button type="button" aria-label={summary} aria-expanded={isOpen}
      aria-controls={isOpen ? detailId : undefined} aria-describedby={isOpen ? detailId : undefined}
      className="inline-flex h-10 w-10 items-center justify-center rounded-full text-violet-700 hover:bg-violet-50 focus-visible:outline-violet-600"
      onClick={() => setState(current => current === 'pinned' ? 'closed' : 'pinned')}>
      <svg width="26" height="26" viewBox="0 0 26 26" fill="none" aria-hidden="true">
        <circle cx="13" cy="13" r="10" stroke="#ddd6fe" strokeWidth="3" />
        {percent > 0 && <circle cx="13" cy="13" r="10" pathLength="100" stroke="currentColor"
          strokeWidth="3" strokeDasharray={`${percent} 100`} transform="rotate(-90 13 13)" />}
        <circle cx="13" cy="13" r="2" fill="currentColor" />
      </svg>
    </button>
    {isOpen && <div id={detailId} role="tooltip"
      className="absolute bottom-full right-0 z-30 w-48 rounded-xl border border-violet-100 bg-white p-3 text-left text-xs text-slate-700 shadow-lg">
      <strong className="block text-sm text-slate-900">24 小时练习额度</strong>
      <p className="mt-1">已用 {used} 点 · 剩余 {remaining} / {limit} 点</p>
      <p className="mt-2">{Number.isFinite(resetAt)
        ? <>下次恢复：<time dateTime={quota.nextResetAt}>{localTime.format(resetAt)}</time></>
        : used > 0 ? '下次恢复时间暂不可用' : '当前没有待恢复的点数'}</p>
      {Number.isFinite(resetAt) && <p className="mt-1 text-slate-500">点数按每次使用时间逐笔恢复。</p>}
    </div>}
  </div>;
}

export default function VoiceModelControls({ catalog, model, onModel, disabled }) {
  const rows = [...(catalog?.models || [])].sort((a, b) => sortByLabel.compare(a.label, b.label));
  const quota = catalog?.quota;
  return <>
    <label className="inline-flex min-w-0 items-center">
      <span className="sr-only">模型</span>
      <select className="h-10 max-w-full rounded-lg border border-slate-200 bg-white px-2 text-sm text-slate-700"
        value={model} disabled={disabled} onChange={event => onModel(event.target.value)}>
        {!model && <option value="">{catalog ? '暂无可用模型' : '正在读取模型…'}</option>}
        {rows.map(row => <option key={row.id} value={row.id} disabled={!row.available}>
          {row.label} · {row.multiplier} 点{!row.available && (row.reason === 'model_disabled' ? ' · 已停用' : ' · 暂不可用')}
        </option>)}
      </select>
    </label>
    {Number.isFinite(quota?.remaining) && Number.isFinite(quota?.limit) && <QuotaRing quota={quota} />}
  </>;
}
