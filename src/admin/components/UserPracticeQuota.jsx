import { useEffect, useRef, useState } from 'react';
import PreReleaseBadge from '../../components/PreReleaseBadge.jsx';
import { MAX_USER_DAILY_POINTS, saveUserDailyPoints, USER_DAILY_POINTS_FIELD } from '../services/userPracticeQuota';

/** The drawer keys this editor by account, so a pending operation or draft never belongs to the next account. */
export default function UserPracticeQuota({ client, user, onSaved }) {
  const inputId = `practice-daily-points-${encodeURIComponent(user.userId)}`;
  const mounted = useRef(false);
  const saving = useRef(false);
  const [draft, setDraft] = useState(null);
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const current = user[USER_DAILY_POINTS_FIELD] ?? null;
  const value = draft ? draft.text : String(current ?? '');
  const parsed = /^\d+$/.test(value) ? Number(value) : NaN;
  const valid = Number.isInteger(parsed) && parsed <= MAX_USER_DAILY_POINTS;
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function save(next) {
    if (!client || saving.current) return;
    saving.current = true;
    setPending(true);
    setFeedback(null);
    try {
      const patch = await saveUserDailyPoints(client, user.userId, next, draft ? draft.previous : current);
      onSaved(patch);
      if (mounted.current) {
        setDraft(null);
        setFeedback({ message: next === null ? '已恢复全局额度。' : '账户额度已保存。' });
      }
    } catch (error) {
      if (mounted.current) setFeedback({ error: true, message: error?.name === 'ConditionalCheckFailedException'
        ? '账号已变更或已删除，请刷新用户列表后重试。' : '账户额度保存失败，请重试。' });
    } finally {
      saving.current = false;
      if (mounted.current) setPending(false);
    }
  }

  return (
    <section aria-label="练习教练账户额度" className="space-y-2 rounded-lg bg-gray-800 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-medium text-white">练习教练每日额度</h3>
        <PreReleaseBadge />
      </div>
      <p className="text-sm text-gray-300">{current === null ? '当前继承全局额度' : `当前账户额度为 ${current} 点/日`}</p>
      <form className="space-y-2" onSubmit={event => { event.preventDefault(); if (valid && parsed !== current) save(parsed); }}>
        <label htmlFor={inputId} className="block text-sm text-gray-300">账户额度（点/日）</label>
        <input id={inputId} type="number" min="0" max={MAX_USER_DAILY_POINTS} step="1" value={value}
          disabled={pending || !client} onChange={event => {
            setDraft({ text: event.target.value, previous: draft ? draft.previous : current });
            setFeedback(null);
          }} className="rounded bg-gray-900 px-3 py-2 text-white" />
        <p className="text-sm text-gray-400">可设 0 至 1000 点。设为 0 后，此账号不能发起新的云端练习教练请求。</p>
        <div className="flex flex-wrap gap-3">
          <button type="submit" disabled={pending || !client || !valid || parsed === current}
            className="rounded bg-purple-700 px-3 py-2 text-sm text-white disabled:opacity-50">保存账户额度</button>
          <button type="button" disabled={pending || !client || current === null} onClick={() => save(null)}
            className="rounded border border-gray-600 px-3 py-2 text-sm text-gray-200 disabled:opacity-50">恢复全局额度</button>
        </div>
      </form>
      {feedback && <p role={feedback.error ? 'alert' : 'status'} className={feedback.error ? 'text-red-300' : 'text-gray-300'}>{feedback.message}</p>}
    </section>
  );
}
