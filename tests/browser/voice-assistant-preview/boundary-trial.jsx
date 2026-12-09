/** @file 单文件离线试听页。用同一套分析和练习卡，对照自动分段与本机手动标记。 */
import { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import VoiceSampleReport from '../../../src/components/VoiceSampleReport.jsx';
import { analyzeVoiceSample, VOICE_MATERIALS } from '../../../src/utils/voiceAssistantAcoustics.js';
import { decodeMono } from '../../../src/hooks/useVoiceSegmentPlayer.js';
import { connectedReading } from '../../fixtures/connected-reading.mjs';
import { pcmWave } from './rehearsal-wave.mjs';
import './boundary-trial.css';

const material = VOICE_MATERIALS.find(m => m.id === 'wuxi');
function sample() {
  const {pcm,rate,spans} = connectedReading(material.id,{indistinct:true,internalDips:true,changingFlank:true});
  return {id:0, label:'合成连读示例', blob:new Blob([pcmWave(pcm,rate)],{type:'audio/wav'}), pcm,rate,
    auto:analyzeVoiceSample(pcm,rate,material.id), manual:analyzeVoiceSample(pcm,rate,material.id,{manualBounds:spans})};
}

/** 文件由浏览器读取，测量、播放和标注只存于当前页面。切换录音后忽略先前仍在解码的结果。 */
export default function BoundaryTrial({initialTake}) {
  const [take,setTake] = useState(() => initialTake ?? sample());
  const [mode,setMode] = useState('auto');
  const [notice,setNotice] = useState('');
  const [error,setError] = useState('');
  const [ranges,setRanges] = useState(() => initialTake?.bounds?.map(pair => pair.join(' ')).join('\n') ?? '');
  const request = useRef(initialTake?.id ?? 0);
  async function choose(file) {
    if (!file) return;
    const id = ++request.current;
    setError('');
    setNotice('正在读取本机录音…');
    try {
      const {pcm,rate} = await decodeMono(file);
      if (id !== request.current) return;
      const auto = analyzeVoiceSample(pcm,rate,material.id);
      setTake({id,label:file.name,blob:file,pcm,rate,auto,manual:null});
      setMode('auto');
      setRanges('');
    } catch (e) { if (id === request.current) setError(e.message || '无法读取这个 WAV 文件。'); }
    finally { if (id === request.current) setNotice(''); }
  }
  function mark(bounds) {
    const manual = analyzeVoiceSample(take.pcm,take.rate,material.id,{manualBounds:bounds});
    setTake({...take,manual});
    setMode('manual');
  }
  /** 局部确认只更新正在试听的分析，整句手标继续作为单独的一套对照。 */
  function edit(_row,options) {
    if (options.manualBounds) return mark(options.manualBounds);
    const auto = analyzeVoiceSample(take.pcm,take.rate,material.id,options);
    setTake({...take,auto});
  }
  function importRanges() {
    try {
      mark(ranges.trim().split(/\r?\n/).map(line => line.trim().split(/[\s,，]+/).map(Number)));
      setError('');
    } catch (e) { setError(e.message); }
  }
  return <main>
    <h1>连读字界试听</h1>
    <p className="phrase">{material.text}</p>
    <div className="trial-controls">
      <label>用自己的朗读试听 <input type="file" accept=".wav,audio/wav" onChange={e => choose(e.target.files?.[0])}/></label>
      <span>{take.label}</span>
    </div>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    <div className="trial-tabs" role="group" aria-label="选择字界来源">
      <button type="button" aria-pressed={mode==='auto'} onClick={()=>setMode('auto')}>自动分段</button>
      <button type="button" aria-pressed={mode==='manual'} disabled={!take.manual} onClick={()=>setMode('manual')}>{take.id===0 ? '示例参考字界' : '我的标注'}</button>
    </div>
    <VoiceSampleReport key={take.id+'-'+mode} row={{blob:take.blob,analysis:take[mode]}} material={material}
      initialSelected={take.auto.wordGroups?.find(g=>Number.isFinite(g.suggestedSplitSec))?.wordIndex ?? 0} onEdit={edit}/>
    <details className="range-import"><summary>对照已有的逐字时间</summary>
      <label>按原句字序，每行填一字的起止秒数，用空格分隔。
        <textarea rows="5" value={ranges} onChange={e=>setRanges(e.target.value)}/></label>
      <button type="button" disabled={!ranges.trim()} onClick={importRanges}>查看我的标注</button>
    </details>
  </main>;
}

/** 本机预览直接载入同一段朗读，两种字界均用候选版的分析函数计算。 */
async function startTrial() {
  const root = createRoot(document.getElementById('root'));
  const seed = document.getElementById('local-reading');
  if (!seed) {
    root.render(<BoundaryTrial/>);
    return;
  }
  root.render(<main><h1>连读字界试听</h1><p role="status">正在本机读取你的录音和字界…</p></main>);
  try {
    const {wav,bounds} = JSON.parse(seed.textContent);
    const bytes = Uint8Array.from(atob(wav), char => char.charCodeAt(0));
    const blob = new Blob([bytes], {type:'audio/wav'});
    const {pcm,rate} = await decodeMono(blob);
    const take = {id:1, label:'你的原录音 · '+(pcm.length/rate).toFixed(2)+' 秒', blob, pcm, rate, bounds,
      auto:analyzeVoiceSample(pcm,rate,material.id),
      manual:bounds ? analyzeVoiceSample(pcm,rate,material.id,{manualBounds:bounds}) : null};
    root.render(<BoundaryTrial initialTake={take}/>);
  } catch (error) {
    root.render(<main><h1>连读字界试听</h1><p role="alert">{error.message || '浏览器未能读取本机录音。'}</p></main>);
  }
}
startTrial();
