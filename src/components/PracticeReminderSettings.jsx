import PreReleaseBadge from './PreReleaseBadge.jsx';
import { useEffect, useRef, useState } from 'react';
import { authenticatedPost } from '../api.js';

const field = 'mt-1 block w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-gray-900 disabled:bg-gray-100';
const button = 'rounded-lg bg-violet-700 px-4 py-2 font-medium text-white hover:bg-violet-800 disabled:opacity-50';
const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

function browserZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

function validZone(zone) {
  if (!zone || zone.length > 100 || /^[+-]/.test(zone)) return false;
  try {
    new Intl.DateTimeFormat('zh-CN', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function nextDelivery(instant, zone) {
  const date = new Date(instant);
  if (!instant || !Number.isFinite(date.getTime()) || !validZone(zone)) return null;
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: zone, month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(date) + '（' + zone + '）';
}

function errorStatus(error) {
  return error?.statusCode ?? error?.status ?? error?.originalError?.response?.statusCode;
}

function errorCode(error) {
  let body = error?.responseBody ?? error?.originalError?.response?.body ?? error?.response?.body;
  if (typeof body === 'string' && body.length < 2000) {
    try { body = JSON.parse(body); } catch { return ''; }
  }
  return typeof body?.error === 'string' ? body.error : error?.code;
}

function isCurrentSetting(value) {
  return value && typeof value.enabled === 'boolean' && typeof value.verified === 'boolean' && typeof value.available === 'boolean' &&
    Number.isSafeInteger(value.revision) && value.revision >= 0 && clock.test(value.localTime) &&
    (value.timeZone === null || validZone(value.timeZone)) &&
    (value.maskedEmail == null || typeof value.maskedEmail === 'string');
}

function ReminderForm({ ownerId, request }) {
  const [saved, setSaved] = useState(null);
  const [enabled, setEnabled] = useState(false);
  const [time, setTime] = useState('');
  const [zone, setZone] = useState('');
  const [phase, setPhase] = useState('loading');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [generation, setGeneration] = useState(0);
  const [zones] = useState(() => Array.from(new Set([browserZone(), 'UTC', ...(Intl.supportedValuesOf?.('timeZone') || [])])));
  const alive = useRef(false);
  const saving = useRef(false);

  function apply(value) {
    if (!isCurrentSetting(value)) throw new Error('invalid_reminder_response');
    setSaved(value);
    setEnabled(value.enabled);
    setTime(value.localTime);
    setZone(value.timeZone || browserZone());
  }

  useEffect(() => {
    let current = true;
    alive.current = true;
    setPhase('loading');
    setNotice('');
    setError('');
    request('/practice-reminders', { action: 'get' }, ownerId).then(value => {
      if (!current) return;
      apply(value);
      setPhase('ready');
    }).catch(() => {
      if (!current) return;
      setPhase('load-error');
      setError('暂时无法读取提醒设置，请重新读取。');
    });
    return () => { current = false; alive.current = false; };
  }, [ownerId, request, generation]);

  async function save(event) {
    event.preventDefault();
    if (phase !== 'ready' || saving.current || !saved) return;
    setError('');
    setNotice('');
    const timeZone = zone.trim();
    if (enabled && (!saved.available || !saved.verified || !clock.test(time) || !validZone(timeZone))) {
      setError('请确认账户邮箱已验证，并填写有效的时间和时区。');
      return;
    }
    const input = { action: 'set', enabled, expectedRevision: saved.revision };
    if (enabled) {
      input.localTime = time;
      input.timeZone = timeZone;
      if (!saved.enabled) input.consent = true;
    }
    saving.current = true;
    setPhase('saving');
    try {
      const value = await request('/practice-reminders', input, ownerId);
      if (!alive.current) return;
      apply(value);
      setPhase('ready');
      setNotice(value.enabled ? '每日练习提醒已保存。' : '每日练习提醒已关闭。');
    } catch (failure) {
      if (!alive.current) return;
      const code = errorCode(failure);
      if (code === 'verified_email_required' || code === 'reminder_unavailable') {
        setPhase('needs-refresh');
        setError(code === 'verified_email_required' ? '邮箱验证状态已变化。请验证账户邮箱后重新读取。' : '邮件提醒服务暂不可用，请稍后重新读取。');
      } else {
        const conflict = errorStatus(failure) === 409;
        setPhase(conflict ? 'conflict' : 'ready');
        setError(conflict ? '提醒设置已在其他地方更新。请重新读取后再修改。' : '保存尚未确认。请重新读取以核对当前设置。');
      }
    } finally {
      saving.current = false;
    }
  }

  const dirty = saved && (enabled !== saved.enabled || (enabled && (time !== saved.localTime || zone.trim() !== (saved.timeZone || browserZone()))));
  const disabled = phase !== 'ready';
  const next = saved?.enabled ? nextDelivery(saved.nextSendAt, saved.timeZone) : null;
  return (
    <section aria-label="每日练习提醒" className="min-w-0 space-y-3 rounded-xl border border-gray-200 bg-white p-5 shadow-sm">
      <h2 className="text-xl font-semibold text-gray-900">每日练习提醒<PreReleaseBadge /></h2>
      {phase === 'loading' && <p role="status">正在读取提醒设置…</p>}
      {saved && <form onSubmit={save} className="space-y-4">
        {!saved.available && <p role="status" className="text-sm text-amber-800">邮件提醒服务尚未启用。</p>}
        <p className="text-sm text-gray-700">{saved.verified
          ? '收件邮箱：' + (saved.maskedEmail || '已验证的账户邮箱')
          : '请先验证账户邮箱，再开启每日邮件提醒。'}</p>
        <label className="flex items-center gap-2 font-medium">
          <input type="checkbox" checked={enabled} disabled={disabled || ((!saved.available || !saved.verified) && !saved.enabled)}
            onChange={event => { setEnabled(event.target.checked); setNotice(''); }} />
          每天给我发送练习提醒邮件
        </label>
        {enabled && <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-sm">提醒时间
            <input type="time" required step="60" className={field} value={time} disabled={disabled}
              onChange={event => { setTime(event.target.value); setNotice(''); }} />
          </label>
          <label className="text-sm">提醒时区
            <input type="text" required maxLength={100} autoComplete="off" list="practice-reminder-zones" className={field}
              value={zone} disabled={disabled} onChange={event => { setZone(event.target.value); setNotice(''); }} />
            <datalist id="practice-reminder-zones">{zones.map(value => <option key={value} value={value} />)}</datalist>
          </label>
        </div>}
        {next && <p className="text-sm text-gray-600">按已保存设置，下次预计发送于 {next}</p>}
        <button type="submit" className={button} disabled={disabled || !dirty || (enabled && (!saved.available || !saved.verified))}>
          {phase === 'saving' ? '正在保存…' : '保存提醒设置'}
        </button>
      </form>}
      {notice && <p role="status" className="text-sm text-green-800">{notice}</p>}
      {error && <div className="space-y-2"><p role="alert" className="text-sm text-red-700">{error}</p>
        <button type="button" className="text-sm text-violet-800 underline" disabled={phase === 'saving'}
          onClick={() => setGeneration(value => value + 1)}>重新读取提醒设置</button></div>}
    </section>
  );
}

export default function PracticeReminderSettings({ ownerId, request = authenticatedPost }) {
  return ownerId ? <ReminderForm key={ownerId} ownerId={ownerId} request={request} /> : null;
}
