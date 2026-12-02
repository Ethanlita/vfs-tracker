import PreReleaseBadge from './PreReleaseBadge.jsx';
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';

const weekdays = ['一', '二', '三', '四', '五', '六', '日'];
const allDays = weekdays.map((_, index) => index + 1);
const buttonStyle = 'rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-800 hover:bg-gray-50 disabled:opacity-50';
const fieldStyle = 'block w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-gray-900';

function newItem(exercise) {
  return { id: crypto.randomUUID(), exerciseId: exercise.id, title: exercise.title };
}

function scheduleText(days) {
  return !days || days.length === 7 ? '每天' : '周' + [...days].sort((a, b) => a - b).map(n => weekdays[n - 1]).join('、');
}

// 同一计划的同一练习日有相同的会话 ID，切换计划后仍能找回已完成项。
async function plannedSessionId(day, planId) {
  const bytes = new TextEncoder().encode(day + '/' + planId);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return 'p-' + Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}

function PlanEditor({ initial, exercises, locked, onSave, onCancel }) {
  const [plan, setPlan] = useState(() => initial ? {
    ...initial, days: initial.days || allDays, items: initial.items.map(item => ({ ...item }))
  } : { id: crypto.randomUUID(), title: '', days: allDays, items: [newItem(exercises[0])] });
  const canSave = plan.title.trim() && plan.days.length > 0 && plan.items.length > 0;
  const change = value => setPlan(current => ({ ...current, ...value }));
  function replace(index, exerciseId) {
    const exercise = exercises.find(row => row.id === exerciseId);
    if (exercise) change({ items: plan.items.map((item, i) => i === index ? newItem(exercise) : item) });
  }
  function moveUp(index) {
    const items = [...plan.items];
    [items[index - 1], items[index]] = [items[index], items[index - 1]];
    change({ items });
  }
  return (
    <form className="space-y-4 rounded-xl border border-indigo-200 bg-white p-4"
      onSubmit={event => { event.preventDefault(); if (canSave && !locked) onSave({ ...plan, title: plan.title.trim() }); }}>
      <fieldset disabled={locked} className="min-w-0 space-y-4">
        <legend className="font-semibold">{initial ? '编辑练习计划' : '新建练习计划'}</legend>
        <label className="block text-sm">计划名称
          <input className={fieldStyle} required maxLength={80} value={plan.title}
            onChange={event => change({ title: event.target.value })} />
        </label>
        <fieldset className="flex flex-wrap gap-3">
          <legend className="mb-1 text-sm">练习日</legend>
          {weekdays.map((label, index) => {
            const value = index + 1;
            return <label key={label} className="flex items-center gap-1 text-sm"><input type="checkbox"
              checked={plan.days.includes(value)} onChange={event => change({ days: event.target.checked
                ? [...plan.days, value].sort((a, b) => a - b) : plan.days.filter(n => n !== value) })} />周{label}</label>;
          })}
        </fieldset>
        <ol className="space-y-2">
          {plan.items.map((item, index) => <li key={item.id} className="flex flex-wrap items-end gap-2">
            <label className="min-w-0 flex-1 text-sm">第 {index + 1} 项
              <select className={fieldStyle} value={item.exerciseId} onChange={event => replace(index, event.target.value)}>
                {!exercises.some(row => row.id === item.exerciseId) && <option value={item.exerciseId}>{item.title}</option>}
                {exercises.map(row => <option key={row.id} value={row.id}>{row.title}</option>)}
              </select>
            </label>
            {index > 0 && <button type="button" className={buttonStyle} onClick={() => moveUp(index)}
              aria-label={'上移第 ' + (index + 1) + ' 项'}>上移</button>}
            <button type="button" className={buttonStyle} disabled={plan.items.length === 1}
              aria-label={'移除第 ' + (index + 1) + ' 项'}
              onClick={() => change({ items: plan.items.filter(row => row.id !== item.id) })}>移除</button>
          </li>)}
        </ol>
        <button type="button" className={buttonStyle} disabled={plan.items.length >= 30}
          onClick={() => change({ items: [...plan.items, newItem(exercises[0])] })}>添加练习项目</button>
        <div className="flex flex-wrap gap-2">
          <button type="submit" className="btn-primary" disabled={!canSave}>保存计划</button>
          <button type="button" className={buttonStyle} onClick={onCancel}>取消</button>
        </div>
      </fieldset>
    </form>
  );
}

const VoiceAssistantPlans = forwardRef(function VoiceAssistantPlans({
  state, day, request, onStateChange, onStart, onError, busy = false, onBusyChange, exercises = []
}, ref) {
  const [editor, setEditor] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState('');
  const [extraId, setExtraId] = useState('');
  const lock = useRef(false);
  const mounted = useRef(false);
  const busyListener = useRef(onBusyChange);
  useEffect(() => { busyListener.current = onBusyChange; }, [onBusyChange]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (lock.current) busyListener.current?.(false);
    };
  }, []);
  const plans = state?.plans || [];
  const weekday = new Date(day + 'T12:00:00').getDay() || 7;
  const due = plans.filter(plan => !plan.days || plan.days.includes(weekday));
  const today = state?.session?.date === day ? state.session : null;
  const done = new Set(today?.completedItemIds || []);
  const active = today && today.items.some(item => !done.has(item.id)) ? today : null;
  const locked = busy || working;

  async function run(action) {
    if (!state || busy || lock.current) return;
    lock.current = true;
    setWorking(true);
    setNotice('');
    onBusyChange?.(true);
    try {
      await action();
    } catch (error) {
      if (!mounted.current) return;
      let reason = error?.message || '请求失败，请再试一次。';
      if (error?.status === 409 || error?.statusCode === 409 || error?.code === 'revision_conflict' || /conflict|revision/i.test(reason)) {
        // 新版本可能已删除或替换正在编辑的项目，须从最新计划重新打开编辑器。
        setEditor(null);
        setDeleting(null);
        try {
          const latest = await request('state.get', {});
          if (mounted.current) onStateChange(latest);
          reason = '计划已在其他页面更新。请核对最新内容后再试一次。';
        } catch { reason = '计划已发生变化，读取最新进度失败。请刷新后再试。'; }
      }
      if (mounted.current) { setNotice(reason); onError?.(reason); }
    } finally {
      lock.current = false;
      if (mounted.current) { setWorking(false); onBusyChange?.(false); }
    }
  }

  async function write(op, payload) {
    const latest = await request(op, { ...payload, expectedRevision: state.revision });
    if (mounted.current) onStateChange(latest);
    return latest;
  }

  function startToday(planId, exerciseId) {
    return run(async () => {
      if (active) {
        const switching = (planId && planId !== active.planId) || exerciseId;
        if (switching) { setNotice('先继续当前练习。完成这一组后可以开始另一项。'); return; }
      }
      let session = active;
      if (!session) {
        const selected = exerciseId ? null : planId ? due.find(p => p.id === planId) : due.length === 1 ? due[0] : null;
        if (planId && !selected) { setNotice('这项计划今天没有安排。'); return; }
        if (!selected && !exerciseId && due.length > 1) { setNotice('今天有多个计划，请从列表中选择。'); return; }
        if (!selected && !exerciseId && today && today.items.every(item => done.has(item.id))) {
          setNotice('今天这一组已经完成。需要加练时，可以选择单项练习。'); return;
        }
        if (selected) {
          const id = await plannedSessionId(day, selected.id);
          session = today?.planId === selected.id ? today :
            { id, date: day, planId: selected.id, items: selected.items.map(item => ({ ...item })), completedItemIds: [] };
        } else {
          const choice = exercises.find(row => row.id === (exerciseId || extraId)) || exercises[0];
          if (!choice) { setNotice('当前没有可用的练习项目。'); return; }
          session = { id: crypto.randomUUID(), date: day, items: [newItem(choice)], completedItemIds: [] };
        }
      }
      const query = await request('events.query', { sessionId: session.id, types: ['self_practice'], limit: 100 });
      if (!mounted.current) return;
      const completed = new Set(session.completedItemIds || []);
      for (const event of query.events || []) {
        if (event.link?.sessionId === session.id) completed.add(event.link.itemId);
      }
      const ids = session.items.filter(item => completed.has(item.id)).map(item => item.id);
      const item = session.items.find(row => row.id === session.activeItemId && !completed.has(row.id)) ||
        session.items.find(row => !completed.has(row.id));
      if (!item) {
        if (today?.id === session.id && ids.length !== done.size) {
          const { activeItemId: _finished, ...snapshot } = session;
          await write('session.save', { session: { ...snapshot, completedItemIds: ids } });
        }
        if (mounted.current) setNotice('今天这组练习已全部完成。');
        return;
      }
      if (!exercises.some(exercise => exercise.id === item.exerciseId)) {
        setNotice('当前版本无法打开「' + item.title + '」。请检查计划中的练习项目。'); return;
      }
      const latest = await write('session.save', { session: { ...session, completedItemIds: ids, activeItemId: item.id } });
      if (mounted.current) await onStart({ session: latest.session, item });
    });
  }

  useImperativeHandle(ref, () => ({ startToday }));
  function savePlan(plan) {
    return run(async () => {
      await write(editor?.plan ? 'plan.update' : 'plan.create', { plan });
      if (mounted.current) { setEditor(null); setNotice('计划已保存。'); }
    });
  }
  function removePlan(plan) {
    return run(async () => {
      await write('plan.delete', { planId: plan.id });
      if (mounted.current) { setDeleting(null); setNotice('计划已删除。'); }
    });
  }
  return (
    <section aria-label="练习计划" className="space-y-4 rounded-2xl border border-gray-200 bg-white p-4 sm:p-6">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">练习计划<PreReleaseBadge /></h2>
        <button type="button" className={buttonStyle} disabled={locked || !state || !exercises.length || plans.length >= 20}
          onClick={() => { setDeleting(null); setEditor({ plan: null }); }}>新建计划</button>
      </header>
      {!state ? <p className="text-sm text-gray-600">连接账户后可以查看今天的练习进度。</p> : <>
        {today && <p className="text-sm text-gray-700">本组进度 {done.size} / {today.items.length}</p>}
        {active && onStart && <button type="button" className="btn-primary" disabled={locked}
          onClick={() => startToday()}>继续今天的练习</button>}
        {!plans.length && <p className="text-sm text-gray-600">{onStart ? '还没有练习计划。可以先练一次，也可以按星期安排练习。' : '还没有练习计划。'}</p>}
        {plans.length > 0 && !due.length && <p className="text-sm text-gray-600">今天没有排定练习。</p>}
        <ul className="space-y-3">
          {plans.map(plan => {
            const scheduled = due.some(candidate => candidate.id === plan.id);
            return <li key={plan.id} className="space-y-2 border-t border-gray-200 pt-3">
              <div className="font-medium">{plan.title}</div>
              <p className="text-sm text-gray-600">{scheduleText(plan.days)} · {plan.items.map(item => item.title).join(' → ')}</p>
              <div className="flex flex-wrap gap-2">
                {onStart && scheduled && !active && <button type="button" className={buttonStyle} disabled={locked}
                  onClick={() => startToday(plan.id)}>开始或继续「{plan.title}」</button>}
                <button type="button" className={buttonStyle} disabled={locked || !exercises.length}
                  onClick={() => { setDeleting(null); setEditor({ plan }); }}>编辑<span className="sr-only">「{plan.title}」</span></button>
                <button type="button" className={buttonStyle} disabled={locked} onClick={() => { setEditor(null); setDeleting(plan.id); }}>
                  删除<span className="sr-only">「{plan.title}」</span></button>
              </div>
              {deleting === plan.id && <div className="flex flex-wrap items-center gap-2" role="group" aria-label="确认删除计划">
                <span className="text-sm">删除「{plan.title}」？已完成的练习记录会保留。</span>
                <button type="button" className={buttonStyle} disabled={locked} onClick={() => removePlan(plan)}>确认删除</button>
                <button type="button" className={buttonStyle} disabled={locked} onClick={() => setDeleting(null)}>取消</button>
              </div>}
            </li>;
          })}
        </ul>
        {onStart && !active && exercises.length > 0 && <div className="flex flex-wrap items-end gap-2">
          <label className="text-sm">单项练习
            <select className={fieldStyle} disabled={locked} value={extraId || exercises[0].id} onChange={e => setExtraId(e.target.value)}>
              {exercises.map(exercise => <option key={exercise.id} value={exercise.id}>{exercise.title}</option>)}
            </select>
          </label>
          <button type="button" className={buttonStyle} disabled={locked}
            onClick={() => startToday(undefined, extraId || exercises[0].id)}>练一次</button>
        </div>}
        {editor && <PlanEditor key={editor.plan?.id || 'new'} initial={editor.plan} exercises={exercises}
          locked={locked} onSave={savePlan} onCancel={() => setEditor(null)} />}
      </>}
      {notice && <p role="status" className="text-sm font-medium text-indigo-800">{notice}</p>}
    </section>
  );
});

export default VoiceAssistantPlans;
