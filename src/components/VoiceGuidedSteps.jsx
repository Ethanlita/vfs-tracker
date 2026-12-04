import { useRef, useEffect, useState } from 'react';
import { getSharedAudioContext } from '../utils/audioContextManager.js';
import { GUIDED_VERSION, pitchError } from '../utils/guidedVoicePractice.js';
import { numberText } from './VoiceAssistantSkills.js';

const btn = 'rounded-lg border bg-white px-3 py-2 text-sm hover:bg-violet-50 disabled:opacity-50';
const breathingSteps = [
  '坐稳或站稳，松开肩膀。按平时的节奏呼吸一次，留意身体哪里在移动。',
  '让一口气自然进来，嘴唇微启，轻轻呼出去。呼到舒服的位置就自然换气。',
  '再轻松呼吸一轮，比较这次和第一轮，哪一遍更省力？',
];

export function BreathingPractice({flow, busy, onCommit, onClose, onEffortChange, onFeedback}) {
  const [completed, setCompleted] = useState(0);
  const [effort, setEffort] = useState(flow.effort || 'unknown');
  const [error, setError] = useState('');
  const saving = useRef(false);
  const stop = ['high','pain'].includes(effort);
  async function save() {
    if (saving.current || busy) return;
    saving.current = true;
    try {
      setError('');
      await onCommit({ flow, rows:[], effort, preference:'unsure', interrupted:stop,
        guided:{ mode:'breathing', version:GUIDED_VERSION, completedSteps:completed, comfort:effort, source:'self_report' } });
    } catch (e) { setError(e.message); }
    finally { saving.current = false; }
  }
  return <section className="vc-task-card space-y-4" aria-label="基础呼吸练习">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="text-xl font-semibold">{flow.exercise.title}</h2>
      <button className={btn} disabled={busy} onClick={onClose}>返回对话</button>
    </header>
    <p className="text-sm text-gray-600">跟着自己的呼吸节奏完成动作，最后记录体感。本练习无需麦克风。</p>
    {completed < breathingSteps.length && !stop && <div className="space-y-4 rounded-xl bg-violet-50 p-4 text-center">
      <p className="text-sm text-violet-700">第 {completed + 1} / {breathingSteps.length} 步</p>
      <p className="font-medium">{breathingSteps[completed]}</p>
      <button className={btn} disabled={busy} onClick={()=>setCompleted(n=>Math.min(n+1,breathingSteps.length))}>已完成这一步</button>
    </div>}
    {completed === breathingSteps.length && <p role="status">三个步骤已完成，选一下这一轮的体感。</p>}
    <label className="vc-task-field">呼吸时的费力度 <select value={effort} disabled={busy}
      className="vc-task-select" onChange={e=>{setEffort(e.target.value);onEffortChange?.(e.target.value);}}>
      <option value="unknown">尚未选择</option><option value="easy">轻松</option><option value="some">稍费力</option>
      <option value="high">很费力或头晕</option><option value="pain">疼痛</option></select></label>
    {stop && <p role="status">停在这里，回到自然呼吸。可以记录这次体感。</p>}
    {(stop || completed === breathingSteps.length) && <button className="btn-primary" disabled={busy || effort==='unknown'} onClick={save}>
      {stop?'结束并记录感受':'完成并保存本次事件'}</button>}
    {error && <p role="alert">{error}</p>}
    {onFeedback && <button type="button" className={btn} onClick={() => onFeedback({skill:flow.skill, title:flow.exercise.title,
      exerciseId:flow.exercise.id, stage:'breathing', step:Math.min(completed+1,breathingSteps.length),
      status:error ? 'failed' : 'practicing', attemptCount:0, ...(error ? {message:'保存本次练习失败。'} : {})})}>反馈这张练习卡</button>}
  </section>;
}

export function ReferenceTone({hz, disabled, onPlaying}) {
  const oscillator = useRef(null);
  const [error,setError] = useState('');
  const mounted = useRef(false);
  useEffect(()=>{
    mounted.current = true;
    return ()=>{
      mounted.current = false;
      if (oscillator.current) { oscillator.current.onended=null; oscillator.current.stop(); oscillator.current.disconnect(); }
    };
  },[]);
  async function play() {
    if (!hz || disabled || oscillator.current) return;
    onPlaying(true);
    try {
      setError('');
      const ctx = getSharedAudioContext();
      if (ctx.state==='suspended') await ctx.resume();
      if (!mounted.current) return;
      const osc=ctx.createOscillator(), gain=ctx.createGain();
      const now=ctx.currentTime;
      osc.frequency.value=hz; gain.gain.setValueAtTime(0,now);
      gain.gain.linearRampToValueAtTime(.075,now+.04); gain.gain.setValueAtTime(.075,now+.64);
      gain.gain.linearRampToValueAtTime(0,now+.76);
      osc.connect(gain); gain.connect(ctx.destination); oscillator.current=osc;
      osc.onended=()=>{osc.disconnect();gain.disconnect();oscillator.current=null;onPlaying(false);};
      osc.start(now); osc.stop(now+.78);
    } catch { if (mounted.current) { oscillator.current=null;onPlaying(false);setError('示范音暂时无法播放，可重新点试听。'); } }
  }
  return <div><button className={btn} disabled={!hz || disabled} type="button" onClick={play}>试听这一步的目标音</button>
    {error && <p role="alert" className="text-sm">{error}</p>}</div>;
}

export function PitchSteps({offsets, step, base, targets, measured, latest, disabled, onStep, onPlaying}) {
  const difference=pitchError(measured[step],targets[step]);
  const movement=step ? offsets[step]-offsets[step-1] : 0;
  return <div className="space-y-3 rounded-xl border border-violet-100 bg-violet-50 p-4">
    <p className="font-semibold">{step===0?'先找舒服的起音':'第 '+(step+1)+' 音 · '+(offsets[step]===0?'回到起音':movement>0?'向上 '+movement+' 个半音':'向下 '+(-movement)+' 个半音')}</p>
    <p>{step===0?'用平常说话时最轻松的音高哼一个稳定的音，录一遍。这个音将成为你自己的起点。':
      '先听示范音。等声音停下，用舒服的音量轻哼同一个音，再回听。'}</p>
    <div className="flex flex-wrap gap-2" aria-label="音阶步骤">{offsets.map((offset,i)=>
      <button type="button" key={i} className={btn} disabled={disabled || (i>0 && !base) || (i>0 && measured[i-1]===null && measured[i]===null)}
        aria-current={step===i?'step':undefined} onClick={()=>onStep(i)}>{i+1} · {offset>0?'+':''}{offset}</button>)}</div>
    {Number.isFinite(targets[step]) && <><p className="text-sm">起音 {numberText(base,1)} Hz · 本步目标 {numberText(targets[step],1)} Hz</p>
      <ReferenceTone hz={targets[step]} disabled={disabled} onPlaying={onPlaying}/></>}
    {step>0 && Number.isFinite(difference) && <p aria-live="polite">这一步实测 {numberText(measured[step],1)} Hz，{Math.abs(difference)<.05?'与目标接近':(difference>0?'比目标高 ':'比目标低 ')+numberText(Math.abs(difference),1)+' 个半音'}。</p>}
    {latest && measured[step]===null && <p className="text-sm">这一音缺少足够覆盖的可信音高，回听后单独重录这一步。</p>}
  </div>;
}

export function OnsetObservation({row, baseline}) {
  const value=row?.guided?.riseMs;
  const base=baseline?.guided?.riseMs;
  const periodicity=row?.analysis?.syllables?.[0]?.periodicity;
  return <div className="space-y-2 rounded-xl border border-violet-100 bg-violet-50 p-4">
    <h3 className="font-semibold">起音的录音线索</h3>
    {Number.isFinite(value)?<p>本遍起始电平上升用时约 {value} 毫秒{Number.isFinite(base)?'，第一遍约 '+base+' 毫秒':''}。</p>:
      <p>这一遍没有测到清楚的电平上升段。下一遍录音时，开口前先留片刻安静。</p>}
    {Number.isFinite(periodicity) && <p className="text-sm">元音可信帧的周期性中位数 {numberText(periodicity,2)}。</p>}
    <p className="text-sm text-gray-600">回听开头，比较哪一遍更顺、更省力。电平上升时间会受麦克风和元音影响，闭合程度无法仅凭这两个量确定。</p>
  </div>;
}
