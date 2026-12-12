import { useMemo, useState } from 'react';
import { waveformPath } from '../utils/voiceWaveform.js';
import './VoiceJoinAudition.css';

const ms = seconds => Math.round(seconds * 1000);
const secondsText = millis => (millis / 1000).toFixed(3);

/** 在一个连读组的原始录音上独立试听两侧；窗口缩放只改变显示，回放始终使用完整的左右片段。 */
export default function VoiceJoinAudition({group, chars, decoded, clip, confirmed, disabled, onChange}) {
  const {startSec,endSec,suggestedSplitSec} = group;
  const min = Math.floor(startSec*1000)+1, max = Math.ceil(endSec*1000)-1;
  const initial = confirmed ?? suggestedSplitSec;
  const [point, setPoint] = useState(() => Number.isFinite(initial) ? ms(initial) : null);
  const [zoom, setZoom] = useState(1);
  const [center, setCenter] = useState(() => point ?? (min+max)/2);
  const [saving,setSaving] = useState(false);
  const [error,setError] = useState('');
  const span = Math.max(1, Math.round((max-min)/zoom));
  const left = Math.max(min, Math.min(max-span, Math.round(center-span/2)));
  const right = Math.min(max,left+span);
  const path = useMemo(() => waveformPath(decoded.pcm.subarray(
    Math.round(left*decoded.rate/1000), Math.round(right*decoded.rate/1000)
  )), [decoded, left, right]);
  const hasPoint = point !== null;
  const moved = hasPoint && (!Number.isFinite(initial) || point !== ms(initial));
  const stateLabel = moved ? '手动微调 · 待确认' : confirmed !== undefined ? '已确认字界' :
    group.source === 'spectral' ? '频谱转折 · 模型复核' : group.source === 'models' ? '双模型估计' :
    suggestedSplitSec !== undefined ? '建议切点 · 待回听' : '整组连读';
  const pct = hasPoint ? 100*(point-left)/(right-left) : 0;
  const locked = disabled || saving;
  function move(value) {
    clip.stop();
    setPoint(Math.min(max, Math.max(min, Math.round(value))));
  }
  function magnify(factor) {
    setCenter(point ?? (min+max)/2);
    setZoom(factor);
  }
  /** 只有明确确认或撤销才重新计算。拖动、缩放和回放均保留在本机试听状态。 */
  async function save(value) {
    clip.stop();
    setError('');
    setSaving(true);
    try { await onChange(value); }
    catch (e) { setError(e.message || '未能更新这处字界，请重试。'); }
    finally { setSaving(false); }
  }
  const label = chars.join('｜');
  return <section className="vc-join" aria-label={label+'的字界试听'}>
    <header><h4>{label}</h4><span>{stateLabel}</span></header>
    {!hasPoint ? <div className="vc-join-actions">
      <button type="button" onClick={()=>clip.play(startSec,endSec)}>听整组</button>
      <button type="button" disabled={locked} onClick={()=>move((min+max)/2)}>手动放置试听切点</button>
    </div> : <>
      <div className="vc-join-tools"><span>切点 <output>{secondsText(point)} 秒</output></span>
        <div role="group" aria-label="波形缩放">{[1,2,4].map(factor=><button key={factor} type="button"
          aria-pressed={zoom===factor} onClick={()=>magnify(factor)}>{factor}×</button>)}</div>
      </div>
      <div className="vc-join-wave" style={{'--join-point':pct+'%'}}>
        <svg viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
          <path d="M0 50H1000" stroke="#b5a2ae" vectorEffect="non-scaling-stroke"/><path d={path} fill="#51404e"/>
        </svg>
        <i aria-hidden="true"/>
        <input type="range" aria-label={label+'切点'} min={left} max={right} step="1" value={point}
          aria-valuetext={secondsText(point)+' 秒'} disabled={locked}
          onChange={event=>move(Number(event.target.value))}
          onKeyDown={event=>{
            if (!event.shiftKey || !['ArrowLeft','ArrowRight'].includes(event.key)) return;
            event.preventDefault();
            move(Math.min(right,Math.max(left,point+(event.key==='ArrowRight' ? 10 : -10))));
          }}/>
      </div>
      <div className="vc-join-times"><span>{secondsText(left)} 秒</span><span>{secondsText(right)} 秒</span></div>
      <p className="vc-join-hint">拖动竖线或用方向键微调 1 毫秒，按住 Shift 可调 10 毫秒。</p>
      <div className="vc-join-actions">
        <button type="button" onClick={()=>clip.play(startSec,point/1000)}>听「{chars[0]}」</button>
        <button type="button" onClick={()=>clip.play(point/1000,endSec)}>听「{chars[1]}」</button>
        <button type="button" onClick={()=>clip.play(startSec,endSec)}>听整组</button>
        <button type="button" className="vc-join-apply" disabled={locked || (confirmed !== undefined && point===ms(confirmed))}
          onClick={()=>save(point/1000)}>{confirmed === undefined ? '确认这处字界' : '更新字界'}</button>
        {moved && <button type="button" disabled={locked} onClick={()=>{
          clip.stop();
          if (Number.isFinite(initial)) { setPoint(ms(initial)); setCenter(ms(initial)); }
          else { setPoint(null); setZoom(1); }
        }}>{Number.isFinite(initial) ? '复位到 '+secondsText(ms(initial))+' 秒' : '保留整组'}</button>}
        {confirmed !== undefined && <button type="button" disabled={locked} onClick={()=>save(null)}>撤销确认</button>}
      </div>
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
