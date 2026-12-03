import { useEffect, useMemo, useRef, useState } from 'react';
import { getSharedAudioContext } from '../utils/audioContextManager.js';
import { clampTime, neighborLimits, validRange, waveformPath } from '../utils/voiceWaveform.js';

const button = 'rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm hover:bg-gray-50 disabled:opacity-50';
const edgeLabels = ['开始', '结束'];

/** 在已解码的本机录音上逐字划区；同一份 PCM 供绘图、选段回放和最终声学分析使用。 */
export default function VoiceWaveformEditor({ decoded, syllables, initialBounds, initialSelected, guides, playerRef, onSave, onCancel }) {
  const { pcm, rate } = decoded;
  const duration = pcm.length / rate;
  const [bounds, setBounds] = useState(() => syllables.map((_, i) => {
    const range = initialBounds[i];
    return range ? [Math.max(0, range.startSec), Math.min(duration, range.endSec)] : [null, null];
  }));
  const [selected, setSelected] = useState(initialSelected);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [playing, setPlaying] = useState(false);
  const source = useRef(null);
  const playbackBuffer = useRef(null);
  const drag = useRef(null);
  const shape = useMemo(() => waveformPath(pcm), [pcm]);
  const separators = Array.isArray(guides) ? guides.filter(t => Number.isFinite(t) && t > 0 && t < duration) : [];
  const [left, right] = neighborLimits(bounds, selected, duration);
  const range = bounds[selected];
  const ready = validRange(range, left, right);
  const marked = bounds.filter((pair, i) => validRange(pair, ...neighborLimits(bounds, i, duration))).length;
  const complete = marked === bounds.length;

  function stopPreview() {
    if (source.current) {
      source.current.onended = null;
      source.current.stop();
      source.current.disconnect();
      source.current = null;
    }
    setPlaying(false);
  }
  useEffect(() => {
    const player = playerRef.current;
    player?.addEventListener('play', stopPreview);
    return () => {
      player?.removeEventListener('play', stopPreview);
      stopPreview();
    };
  }, [playerRef]);

  /** Web Audio 在准确的片段末尾停止，也不会移动整段录音播放器的播放位置。 */
  async function preview() {
    if (playing) { stopPreview(); return; }
    try {
      setError('');
      playerRef.current?.pause();
      const context = getSharedAudioContext();
      if (!playbackBuffer.current) {
        playbackBuffer.current = context.createBuffer(1, pcm.length, rate);
        playbackBuffer.current.copyToChannel(pcm, 0);
      }
      const node = context.createBufferSource();
      node.buffer = playbackBuffer.current;
      node.connect(context.destination);
      source.current = node;
      node.onended = () => {
        node.disconnect();
        if (source.current === node) { source.current = null; setPlaying(false); }
      };
      node.start(0, range[0], range[1] - range[0]);
      setPlaying(true);
      if (context.state === 'suspended') await context.resume();
    } catch {
      stopPreview();
      setError('未能回听这个片段，请重试。');
    }
  }

  function setRange(pair) {
    setBounds(all => all.map((r, i) => i === selected ? pair : r));
  }
  function endpointLimits(k) {
    return k === 0 ? [left, Math.max(left, range[1] - 0.001)] : [Math.min(right, range[0] + 0.001), right];
  }
  function timeAt(event) {
    const box = event.currentTarget.getBoundingClientRect();
    return clampTime(duration * (event.clientX - box.left) / box.width, left, right);
  }
  function begin(event) {
    if (saving || drag.current || event.button !== 0 || right <= left) return;
    const handle = event.target.closest('[data-endpoint]');
    drag.current = {
      id: event.pointerId, x: event.clientX, start: timeAt(event),
      edge: handle ? Number(handle.dataset.endpoint) : null, before: range,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    stopPreview();
  }
  function move(event) {
    const gesture = drag.current;
    if (!gesture || gesture.id !== event.pointerId) return;
    const pixels = event.clientX - gesture.x;
    if (Math.abs(pixels) < 2) { setRange(gesture.before); return; }
    if (gesture.edge != null) {
      const next = [...gesture.before];
      // 手柄的点击热区宽于边线，按实际移动量调整，轻点不会改变起止时间。
      const delta = pixels * duration / event.currentTarget.getBoundingClientRect().width;
      next[gesture.edge] = clampTime(gesture.before[gesture.edge] + delta, ...endpointLimits(gesture.edge));
      setRange(next);
    } else {
      const time = timeAt(event);
      if (time !== gesture.start) setRange([Math.min(gesture.start, time), Math.max(gesture.start, time)]);
    }
  }
  function finish(event, cancelled = false) {
    const gesture = drag.current;
    if (!gesture || gesture.id !== event.pointerId) return;
    if (cancelled) setRange(gesture.before);
    else move(event);
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }
  function adjust(event, k) {
    if (saving) return;
    const [min, max] = endpointLimits(k);
    const step = event.shiftKey ? 0.1 : 0.01;
    const value = { ArrowLeft: range[k] - step, ArrowDown: range[k] - step,
      ArrowRight: range[k] + step, ArrowUp: range[k] + step, Home: min, End: max }[event.key];
    if (value == null) return;
    event.preventDefault();
    stopPreview();
    const next = [...range];
    next[k] = clampTime(value, min, max);
    setRange(next);
  }
  async function save() {
    if (!complete || saving) return;
    stopPreview();
    setSaving(true);
    setError('');
    try { await onSave(bounds, decoded, selected); }
    catch (e) { setError(e.message || '重新计算失败，请重试。'); setSaving(false); }
  }
  const percent = t => (100 * t / duration) + '%';
  return <fieldset disabled={saving} className="min-w-0 space-y-3 rounded-xl border border-violet-200 bg-white p-3">
    <legend className="px-1 font-semibold">在波形上校准字界</legend>
    <p className="text-sm text-gray-600">点选一个字，在波形上拖出它的范围。拖动两端可微调，字与字之间可以留白。</p>
    <div className="flex flex-wrap gap-1.5">{syllables.map(({ char }, i) =>
      <button key={i} type="button" aria-label={`标记第 ${i + 1} 字 ${char}`} aria-pressed={selected === i}
        className={'min-h-9 min-w-9 rounded-lg border px-2 font-medium ' + (selected === i
          ? 'border-violet-700 bg-violet-700 text-white' : validRange(bounds[i], ...neighborLimits(bounds, i, duration))
            ? 'border-violet-300 bg-violet-50 text-violet-900' : 'border-gray-300 bg-white')}
        onClick={() => { stopPreview(); setSelected(i); setError(''); }}>{char}</button>)}</div>
    <div>
      <div role="group" aria-label="录音波形" className="relative h-28 w-full touch-none select-none overflow-hidden rounded-lg border border-gray-300 bg-slate-50"
        onPointerDown={begin} onPointerMove={move} onPointerUp={e => finish(e)} onPointerCancel={e => finish(e, true)}
        onLostPointerCapture={e => finish(e, true)}>
        {bounds.map((r, i) => validRange(r, 0, duration) && <span key={i} aria-hidden="true"
          className={'pointer-events-none absolute inset-y-0 border-x ' + (i === selected ? 'border-violet-700 bg-violet-200' : 'border-slate-300 bg-slate-200')}
          style={{ left: percent(r[0]), width: percent(r[1] - r[0]) }} />)}
        {separators.map((t, i) =>
          <span key={i} aria-hidden="true" className="pointer-events-none absolute inset-y-0 border-l border-dashed border-slate-600"
            style={{ left: percent(t) }} />)}
        <svg role="img" aria-label="本次录音的振幅波形" viewBox="0 0 1000 100" preserveAspectRatio="none"
          className="pointer-events-none absolute inset-x-0 top-1/4 h-1/2 w-full">
          <path d="M0 50H1000" stroke="#94a3b8" vectorEffect="non-scaling-stroke" />
          <path d={shape} fill="#4c1d95" />
        </svg>
        {ready && edgeLabels.map((label, k) => <span key={label} data-endpoint={k} role="slider" tabIndex={0}
          aria-label={`第${selected + 1}字${label}边界`} aria-valuemin={endpointLimits(k)[0]} aria-valuemax={endpointLimits(k)[1]}
          aria-valuenow={range[k]} aria-valuetext={`${range[k].toFixed(3)} 秒`} onKeyDown={e => adjust(e, k)}
          className={'absolute z-10 grid h-9 w-8 cursor-ew-resize place-items-center rounded-md bg-violet-700 text-xs text-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-3px] ' + (k === 0 ? 'top-0' : 'bottom-0')}
          style={{ left: `clamp(0px, calc(${percent(range[k])} - 1rem), calc(100% - 2rem))` }}>{k ? '止' : '起'}</span>)}
      </div>
      <div aria-hidden="true" className="mt-1 flex justify-between text-xs tabular-nums text-gray-600">
        {[0, 0.25, 0.5, 0.75, 1].map(frac => <span key={frac}>{(duration * frac).toFixed(2)} s</span>)}
      </div>
    </div>
    {separators.length > 0 && <p className="text-xs text-slate-600">虚线是可能的分界，可回听后自行划定每个字。</p>}
    <div className="flex flex-wrap items-center gap-2">
      <strong>第 {selected + 1} 字「{syllables[selected].char}」</strong>
      <span className="text-sm text-gray-600">已标记 {marked} / {bounds.length}</span>
      <span className="text-sm tabular-nums">{ready ? `${range[0].toFixed(3)}–${range[1].toFixed(3)} 秒` : '待标记'}</span>
      <button type="button" className={button} disabled={!ready} onClick={preview}>{playing ? '停止回听' : '回听选区'}</button>
    </div>
    <details className="text-sm">
      <summary className="cursor-pointer">精确输入秒数</summary>
      <div className="mt-2 flex flex-wrap gap-3">{edgeLabels.map((label, k) => <label key={label}>{label}（秒）
        <input type="number" aria-label={`第${selected + 1}字${label}秒`} min={left} max={right} step="0.001"
          className="ms-1 w-24 rounded border border-gray-300 px-2 py-1" value={range[k] ?? ''}
          onChange={e => { stopPreview(); const next = [...range]; next[k] = Number.isFinite(e.target.valueAsNumber) ? e.target.valueAsNumber : null; setRange(next); }} />
      </label>)}</div>
    </details>
    {range.every(Number.isFinite) && !ready && <p role="alert" className="text-sm text-red-700">请将起止时间按顺序放在相邻字之间。</p>}
    <div className="flex flex-wrap gap-2">
      <button type="button" className={button} disabled={!complete} onClick={save}>确认字界并重新计算</button>
      <button type="button" className={button} onClick={onCancel}>取消</button>
    </div>
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
  </fieldset>;

}
