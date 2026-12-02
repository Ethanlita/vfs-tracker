import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import Recorder from './Recorder.jsx';
import { VOICE_MATERIALS } from '../utils/voiceAssistantAcoustics.js';
import { analyzeVoiceSampleInWorker } from '../utils/voiceAssistantAcousticsClient.js';
import { createTemporaryAudioContext } from '../utils/audioContextManager.js';
import { numberText, measuredEvidence } from './VoiceAssistantSkills.js';

const TEST = ['a','i','u','wuxi'];
const field = 'rounded border border-gray-300 px-2 py-1';
const button = 'rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm hover:bg-gray-50 disabled:opacity-50';

async function decodeMono(blob) {
  if (!blob.size || blob.size > 32 * 1024 * 1024) throw Error('请选择小于 32 MB 的有效音频。');
  const {context,close} = createTemporaryAudioContext();
  try {
    const buffer = await context.decodeAudioData(await blob.arrayBuffer());
    if (buffer.duration > 60) throw Error('这份音频超过 60 秒，请截取本次练习再导入。');
    const pcm = new Float32Array(buffer.length);
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
      const data = buffer.getChannelData(channel);
      for (let n = 0; n < data.length; n++) pcm[n] += data[n] / buffer.numberOfChannels;
    }
    return {pcm,rate:buffer.sampleRate};
  } finally { await close(); }
}

function sec(value) { return numberText(value,2); }

function SampleReport({row,material,onEdit,comparison,onWordFeedback,canAsk}) {
  const analysis = row.analysis;
  const audio = useRef(null);
  const end = useRef(null);
  const [url,setUrl] = useState('');
  const [selected,setSelected] = useState(0);
  const [edit,setEdit] = useState(null);
  const [failure,setFailure] = useState('');
  useEffect(() => {
    if (!row.blob) return;
    const objectUrl = URL.createObjectURL(row.blob);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [row.blob]);
  function replay(start,stop) {
    if (!audio.current) return;
    end.current = stop; audio.current.currentTime = start;
    void audio.current.play().catch(() => setFailure('浏览器未能播放这段声音，可使用播放器重试。'));
  }
  const syllable = analysis?.syllables?.[selected];
  const earlier = comparison?.analysis?.materialId === analysis?.materialId ? comparison?.analysis?.syllables?.[selected] : null;
  function wordSummary(s) {
    const fields=[];
    if(Number.isFinite(s.medianF0Hz))fields.push('基频中位数 '+numberText(s.medianF0Hz)+' Hz');
    if(Number.isFinite(s.rmsDbfs))fields.push('相对电平 '+numberText(s.rmsDbfs,1)+' dBFS');
    if(Number.isFinite(s.f2Hz))fields.push('F2 '+numberText(s.f2Hz)+' Hz');
    const measured=(s.f0ContourHz || []).filter(Number.isFinite);
    if(measured.length>=3)fields.push('可测得的音高点（Hz） '+measured.map(v=>numberText(v)).join('、'));
    return fields.join('，') || '本字可用测量不足';
  }
  function editBounds() {
    setEdit(material.syllables.map((_,i) => {
      const s = analysis.syllables[i];
      return s ? [String(s.startSec),String(s.endSec)] : ['',''];
    }));
    setFailure('');
  }
  return <div className="space-y-3">
    {url && <audio controls ref={audio} src={url} className="w-full" aria-label="回放本次录音"
      onTimeUpdate={() => { if (end.current !== null && audio.current?.currentTime >= end.current) {
        audio.current.pause(); end.current = null;
      } }} />}
    {analysis && <>
      <h3 className="font-semibold">本轮实测</h3>
      <dl className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
        <div><dt>可信帧基频中位数</dt><dd>{numberText(analysis.summary.medianF0Hz)} Hz</dd></div>
        <div><dt>有声覆盖</dt><dd>{numberText(100 * analysis.quality.voicedCoverage)}%</dd></div>
        <div><dt>录音相对电平</dt><dd>{numberText(analysis.summary.rmsDbfs,1)} dBFS</dd></div>
        <div><dt>最长连续有声</dt><dd>{sec(analysis.summary.longestVoicedSec)} 秒</dd></div>
      </dl>
      {analysis.quality.flags.length > 0 && <p className="text-sm text-amber-800">{analysis.quality.flags.join(' · ')}</p>}
      {analysis.syllables.length > 0 && <div>
        <p className="text-sm text-gray-600">{analysis.alignment.status === 'manual' ? '已手动标记每个字。' : '以下是估算字界，点字回听核对。'}</p>
        <div className="my-2 flex flex-wrap gap-1">{analysis.syllables.map((s,i) => <button type="button" key={i}
          className={button} aria-pressed={i === selected} aria-label={'试听第 '+(i+1)+' 字 '+s.char}
          onClick={() => {setSelected(i); replay(s.startSec,s.endSec);}}>{s.char}</button>)}</div>
        {syllable && <p className="text-sm">「{syllable.char}」{sec(syllable.startSec)}–{sec(syllable.endSec)} 秒 · 基频 {numberText(syllable.medianF0Hz)} Hz · 相对电平 {numberText(syllable.rmsDbfs,1)} dBFS · F1 / F2 / F3 {numberText(syllable.f1Hz)} / {numberText(syllable.f2Hz)} / {numberText(syllable.f3Hz)} Hz</p>}
        {syllable && onWordFeedback && <div className="space-y-2">
          {earlier && <p className="text-sm">上一遍同一个「{syllable.char}」：{wordSummary(earlier)}。</p>}
          {analysis.alignment.status==='manual' && analysis.quality.usable
            ? <button className={button} disabled={!canAsk} onClick={()=>{
              const first=earlier && comparison?.analysis?.alignment?.status==='manual' ? '；上一遍同字：'+wordSummary(earlier) : '';
              onWordFeedback('我核对了「'+material.text+'」第 '+(selected+1)+' 个字「'+syllable.char+
                '」（'+sec(syllable.startSec)+'–'+sec(syllable.endSec)+' 秒），这遍：'+wordSummary(syllable)+first+
                '。请说明能听什么、下次只试哪个小动作以及如何回听核对。');
            }}>发送已核对的「{syllable.char}」实测，请模型点评</button>
            : <p className="text-sm text-gray-600">手动确认字界后，可以单独请助手点评这个字。</p>}
        </div>}
        {syllable && <details className="mt-2 text-sm"><summary>声调曲线与谱特征</summary>
          <p>基频轨迹（字首至字尾，Hz） {syllable.f0ContourHz.map(v=>numberText(v)).join(' → ')}</p>
          <p>高低频带能量比 {numberText(syllable.highLowBandDb,1)} dB · 周期性 {numberText(syllable.periodicity,2)}。数值可用于比较同一录音条件下的同字，不能据此判断声带闭合或鼻腔位置。</p>
        </details>}
      </div>}
      {!analysis.syllables.length && <p className="text-sm text-gray-600">{analysis.alignment.reason}</p>}
      {material.syllables?.length > 1 && row.blob && <button className={button} onClick={editBounds}>手动校准字界</button>}
      {edit && <fieldset className="space-y-2">
        <legend>按原句顺序标记每个字的起止秒数</legend>
        {edit.map((range,i) => <div key={i} className="flex flex-wrap gap-2 items-center">
          <span>{i+1}. {material.syllables[i].char}</span>
          {range.map((v,k) => <input key={k} className={field+' w-24'} aria-label={`第${i+1}字${k ? '结束' : '开始'}秒`}
            value={v} type="number" min="0" step="0.01" onChange={e => setEdit(edit.map((r,j) => i===j ? r.map((n,b)=>k===b?e.target.value:n) : r))} />)}
          <button className={button} onClick={() => {const [a,b]=range.map(Number); if (b>a && a>=0) replay(a,b);}}>回听</button>
        </div>)}
        <button className={button} onClick={async () => {
          try {
            if (edit.flat().some(v=>v.trim()==='')) throw Error('请为每个字填入起止秒数。');
            await onEdit(row,edit.map(r=>r.map(Number))); setEdit(null); setFailure('');
          } catch (e) { setFailure(e.message); }
        }}>确认字界并重新计算</button> <button className={button} onClick={()=>setEdit(null)}>取消</button>
      </fieldset>}
    </>}
    {row.error && <p role="alert">{row.error}</p>}
    {failure && <p role="alert">{failure}</p>}
  </div>;
}

export default function VoiceAssistantCapture({flow,attempts,onAttempt,onCommit,onAsk,onAskWord,busy,onClose}) {
  const test = flow.skill === 'interactive_test';
  const practice = flow.skill === 'interactive_practice';
  const rows = attempts.filter(r=>r.sessionId === flow.sessionId && r.itemId === flow.itemId);
  const [step,setStep] = useState(() => {
    if (!test) return 0;
    const missing = TEST.findIndex(id => !rows.some(r=>r.materialId===id && r.analysis?.quality.usable));
    return missing < 0 ? TEST.length-1 : missing;
  });
  const [working,setWorking] = useState(false);
  const [recording,setRecording] = useState(false);
  const [effort,setEffort] = useState('unknown');
  const [preference,setPreference] = useState('unsure');
  const [error,setError] = useState('');
  const alive = useRef(true);
  const pending = useRef(null);
  const locked = useRef(false);
  const references = useRef(new Map());
  useEffect(() => {alive.current = true;return () => {alive.current = false;pending.current?.abort();};},[]);
  const materialId = test ? TEST[step] : flow.exercise?.materialId || 'wuxi';
  const material = VOICE_MATERIALS.find(m=>m.id===materialId);
  const matching = rows.filter(r=>r.materialId===materialId);
  const current = matching.at(-1);
  const previous = matching.filter(r=>r.analysis?.quality.usable && r.id !== current?.id).at(-1);
  const usable = current?.analysis?.quality.usable === true;
  const complete = test ? TEST.every(id=>rows.some(r=>r.materialId===id && r.analysis?.quality.usable)) : usable;
  const stop = ['high','pain'].includes(effort);
  const disabled = busy || working || recording;
  async function accept(blob,source) {
    if (!blob || locked.current || busy) return;
    const row = {id:crypto.randomUUID(),sessionId:flow.sessionId,itemId:flow.itemId,materialId,
      createdAt:new Date().toISOString(),source,blob,status:'analyzing'};
    locked.current = true;const controller = new AbortController();pending.current = controller;setWorking(true);setError('');onAttempt(row);
    try {
      const {pcm,rate} = await decodeMono(blob);
      const reference = references.current.get(materialId);
      const analysis = await analyzeVoiceSampleInWorker(pcm,rate,materialId,reference ? {reference} : {},controller.signal);
      if (alive.current) onAttempt({...row,analysis,status:analysis.quality.usable ? 'analyzed' : 'low_quality'});
    } catch(e) {
      if (alive.current) onAttempt({...row,status:'failed',error:e.message || '无法读取这份音频。'});
    } finally {locked.current=false;if(alive.current)setWorking(false);}
  }
  async function edit(row,bounds) {
    if (locked.current) throw Error('上一份音频仍在处理。');
    locked.current=true;setWorking(true);
    const controller=new AbortController();pending.current=controller;
    try{
      const {pcm,rate}=await decodeMono(row.blob);
      const analysis=await analyzeVoiceSampleInWorker(pcm,rate,row.materialId,{manualBounds:bounds},controller.signal);
      if(!alive.current)return;
      references.current.set(row.materialId,{samples:pcm,sampleRate:rate,materialId:row.materialId,bounds});
      onAttempt({...row,analysis,manualBounds:bounds,status:analysis.quality.usable?'analyzed':'low_quality'});
    }finally{locked.current=false;if(alive.current)setWorking(false);}
  }
  function insight() {
    const s = current?.analysis;
    if (stop) return effort==='pain' ? '你标记了疼痛。请结束本轮并休息。' : '你标记了很费力。先结束这轮，可以记录这个感受。';
    if (!s) return '';
    if (!usable) return '这一遍的覆盖或音质不足。回听录音，调整麦克风距离，再用舒服的音量录一次。';
    if (previous) {
      if (!previous.analysis.quality.pitchComparable || !s.quality.pitchComparable) return '有一遍的可信音高只覆盖部分位置。请回听两遍均有测量的同一个字，或用相近音量再读一次。';
      const a = previous.analysis.summary.medianF0Hz,b = s.summary.medianF0Hz;
      if (a>0 && b>0) return '同一材料，上次和本次的音高中位数分别为 '+numberText(a)+' 和 '+numberText(b)+' Hz。回听两遍，选你更喜欢、更轻松的一遍。';
    }
    return practice ? '已完成这一遍。回听目标音，下一遍只试卡片里的一个动作，再比较喜欢哪次。' : '回听并核对字界。可以选一个字查看音高和电平变化，也可以再录一次同样的材料。';
  }
  async function save() {
    try {setError('');await onCommit({flow,rows,effort,preference,interrupted:stop});}
    catch(e){setError(e.message);}
  }
  if (!material) return <p role="alert">此演练材料暂不可用。<button onClick={onClose}>返回</button></p>;
  return <section className="rounded-xl border bg-white p-5 space-y-4" aria-label="本轮声音任务">
    <div className="flex flex-wrap items-start justify-between gap-2"><div>
      <h2 className="text-xl font-semibold">{test ? '交互式嗓音测试' : practice ? flow.exercise.title : '一句话嗓音分析'}</h2>
      <p className="text-sm text-gray-600">{test ? '第 '+(step+1)+' / '+TEST.length+' 项' : '录制或导入本轮声音'}</p></div>
      <button className={button} disabled={disabled} onClick={onClose}>返回对话</button></div>
    <p>{practice ? flow.exercise.cue : material.kind==='vowel' ? '用舒服的音高和音量持续发这个元音，然后停下。' : '请用日常的速度和音量读出这句话。'}</p>
    <p className="rounded-lg bg-violet-50 px-4 py-3 text-lg font-medium">{material.text}</p>
    {flow.exercise?.id==='scale' && <Link to="/scale-practice" target="_blank" rel="noreferrer" className="text-violet-700 underline">打开音阶工具与示范音 ↗</Link>}
    {!stop && <fieldset disabled={busy || working} className="space-y-2">
      <Recorder key={materialId} onRecordingComplete={blob=>accept(blob,'microphone')} onStartRecording={()=>setRecording(true)} onStopRecording={()=>setRecording(false)} onDiscardRecording={()=>setRecording(false)} maxDurationSec={30}/>
      <label className="block text-sm">导入同一材料的录音 <input type="file" disabled={recording} accept="audio/*" onChange={e=>{
        const file=e.target.files?.[0]; e.target.value=''; void accept(file,'import');
      }}/></label>
    </fieldset>}
    {working && <p role="status">正在本机分析…</p>}
    {current && <SampleReport key={current.id} row={current} material={material} onEdit={edit} comparison={previous}
      onWordFeedback={onAskWord} canAsk={!disabled && !stop}/>}
    {previous && <details><summary>回听上一遍</summary><SampleReport key={previous.id} row={previous} material={material} onEdit={edit}/></details>}
    {current?.analysis && <div className="rounded-lg bg-gray-50 p-3 space-y-2"><strong>本轮反馈</strong><p>{insight()}</p>
      {usable && !stop && <button className={button} disabled={disabled} onClick={() => onAsk({
        materialId,algorithmVersion:current.analysis.algorithmVersion,current:measuredEvidence(current.analysis),
        ...(previous ? {previous:measuredEvidence(previous.analysis)} : {})
      },{effort,preference})}>发送本轮实测，请模型给建议</button>}
      <p className="text-xs text-gray-600">这一步会发送所示材料、音高、电平、有声覆盖和自评，原始音频留在本机。</p>
    </div>}
    <div className="flex gap-3 flex-wrap">
      <label>费力度 <select className={field} value={effort} onChange={e=>setEffort(e.target.value)}>
        <option value="unknown">尚未选择</option><option value="easy">轻松</option><option value="some">稍费力</option><option value="high">很费力</option><option value="pain">疼痛</option></select></label>
      {previous && <label>回听偏好 <select className={field} value={preference} onChange={e=>setPreference(e.target.value)}>
        <option value="unsure">不确定</option><option value="previous">上一遍</option><option value="current">这一遍</option><option value="same">差不多</option></select></label>}
    </div>
    {stop && <p role="status">{insight()}</p>}
    {test && !stop && <div className="flex gap-2">
      <button className={button} disabled={!step || disabled} onClick={()=>setStep(step-1)}>上一项</button>
      {step<TEST.length-1 && <button className={button} disabled={!usable || disabled} onClick={()=>setStep(step+1)}>继续下一项</button>}
    </div>}
    {(complete || stop) && <button className="btn-primary" disabled={disabled} onClick={save}>{stop?'结束并记录感受':test?'完成并保存测试事件':'完成并保存本次事件'}</button>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
