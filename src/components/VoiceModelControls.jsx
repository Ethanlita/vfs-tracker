import { useEffect, useId, useRef, useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { Check, ChevronDown } from 'lucide-react';

const sortByLabel = new Intl.Collator('en', { sensitivity: 'base' });
const localTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
});

function QuotaRing({ quota, menuOpen }) {
  const [state, setState] = useState('closed');
  const box = useRef(null);
  const detailId = useId();
  const isOpen = state !== 'closed' && !menuOpen;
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
  return <div ref={box} className="vc-quota"
    onPointerEnter={event => { if (event.pointerType !== 'touch') preview(); }}
    onPointerLeave={() => setState(current => current === 'preview' && !box.current?.contains(document.activeElement) ? 'closed' : current)}
    onFocus={preview}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setState('closed'); }}>
    <button type="button" aria-label={summary} aria-expanded={isOpen}
      aria-controls={isOpen ? detailId : undefined} aria-describedby={isOpen ? detailId : undefined}
      className="vc-quota-trigger"
      onClick={() => setState(current => current === 'pinned' ? 'closed' : 'pinned')}>
      <svg width="26" height="26" viewBox="0 0 26 26" fill="none" aria-hidden="true">
        <circle cx="13" cy="13" r="10" stroke="#f4cddd" strokeWidth="3" />
        {percent > 0 && <circle cx="13" cy="13" r="10" pathLength="100" stroke="currentColor"
          strokeWidth="3" strokeDasharray={`${percent} 100`} transform="rotate(-90 13 13)" />}
        <circle cx="13" cy="13" r="2" fill="currentColor" />
      </svg>
    </button>
    {isOpen && <div id={detailId} role="tooltip"
      className="vc-quota-details">
      <strong className="block text-sm text-slate-900">24 小时练习额度</strong>
      <p className="mt-1">已用 {used} 点 · 剩余 {remaining} / {limit} 点</p>
      <p className="mt-2">{Number.isFinite(resetAt)
        ? <>下次恢复：<time dateTime={quota.nextResetAt}>{localTime.format(resetAt)}</time></>
        : used > 0 ? '下次恢复时间暂不可用' : '当前没有待恢复的点数'}</p>
      {Number.isFinite(resetAt) && <p className="mt-1 text-slate-500">点数按每次使用时间逐笔恢复。</p>}
    </div>}
  </div>;
}

const availabilityLabels = {
  model_disabled: '管理员已停用',
  provider_unconfigured: '服务端未配置密钥',
  provider_access_denied: '服务端无法读取凭据',
  provider_unavailable: '配置服务暂不可用',
  model_unavailable: '此环境暂不可用',
};

/**
 * 为收起的模型菜单提取简称，例如将 Claude Sonnet 5.5、Gemini 4 Hydrogen 和 GPT-6.2 Sol
 * 分别显示为 Sonnet、Hydrogen 和 Sol；无法识别的名称保留原文。
 * @param {string} label 模型目录中的完整显示名称。
 * @returns {string} 当前模型的简称或原显示名称。
 */
function compactLabel(label) {
  const parts = /^(?:Claude |Gemini [\d.]+ |GPT-[\d.]+ )([A-Za-z]+)(?: [\d.]+)?$/.exec(label);
  return parts?.[1] || label;
}

export default function VoiceModelControls({ catalog, model, onModel, disabled }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const descriptionId = useId();
  const menuTitleId = useId();
  const rows = [...(catalog?.models || [])].sort((a, b) => sortByLabel.compare(a.label, b.label));
  const selected = rows.find(row => row.id === model);
  const label = selected ? compactLabel(selected.label) : catalog ? '暂无可用模型' : '正在读取模型…';
  const quota = catalog?.quota;

  return <div className="vc-model-controls" role="group" aria-label="模型与额度">
    {selected && <span id={descriptionId} className="sr-only">{selected.label} · {selected.multiplier} 点</span>}
    <DropdownMenu.Root open={menuOpen && !disabled} onOpenChange={setMenuOpen} modal={false}>
      <DropdownMenu.Trigger type="button" className="vc-model-trigger" disabled={disabled || !rows.length}
        aria-label="模型" aria-describedby={selected ? descriptionId : undefined}>
        <span>{label}</span><ChevronDown size={14} aria-hidden="true" />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content aria-labelledby={menuTitleId} className="vc-model-menu" side="top" sideOffset={8}
          align="start" collisionPadding={8}>
          <DropdownMenu.Label id={menuTitleId} className="vc-model-heading">选择模型</DropdownMenu.Label>
          <DropdownMenu.RadioGroup value={model || ''} onValueChange={onModel}>
            {rows.map(row => <DropdownMenu.RadioItem key={row.id} value={row.id} disabled={!row.available}
              textValue={row.label} className="vc-model-item">
              <span className="vc-model-check" aria-hidden="true">
                <DropdownMenu.ItemIndicator><Check size={15} strokeWidth={2.5} /></DropdownMenu.ItemIndicator>
              </span>
              <span className="vc-model-name">{row.label}
                {!row.available && <small>{availabilityLabels[row.reason] || '暂不可用'}</small>}
              </span>
              <span className="vc-model-cost">{row.multiplier} 点</span>
            </DropdownMenu.RadioItem>)}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
    {Number.isFinite(quota?.remaining) && Number.isFinite(quota?.limit) && <QuotaRing quota={quota} menuOpen={menuOpen && !disabled} />}
  </div>;
}
