import { useEffect, useImperativeHandle, useRef, useState } from 'react';
import { BreathingPractice, OnsetObservation, PitchSteps } from './VoiceGuidedSteps.jsx';
import { GUIDED_VERSION, intervals, modeOf, onsetRiseMs, pitchError, pitchTarget, selfReportText, stepPitch, VIBRATION_LOCATIONS } from '../utils/guidedVoicePractice.js';
import { Link } from 'react-router-dom';
import Recorder from './Recorder.jsx';
import VoiceWaveformEditor from './VoiceWaveformEditor.jsx';
import { VOICE_MATERIALS } from '../utils/voiceAssistantAcoustics.js';
import { analyzeVoiceSampleInWorker } from '../utils/voiceAssistantAcousticsClient.js';
import { decodeMono, useVoiceSegmentPlayer } from '../hooks/useVoiceSegmentPlayer.js';
import { numberText, measuredEvidence } from './VoiceAssistantSkills.js';

const TEST = ['a','i','u','wuxi'];
const vibrationCards = new Set(['resonance','word-contrast','vowel-a','vowel-u','cat-hum','resonance-pitch','phrase-focus']);
const timbreCards = new Set(['lightness','self-review','anchor-ab','transfer-read','transfer-free']);

const field = 'rounded border border-gray-300 px-2 py-1';
const button = 'rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm hover:bg-gray-50 disabled:opacity-50';

/** 在分配解码缓冲前验证用户选取的 WAV 文件头。 */
async function checkWaveFile(file) {
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const container = String.fromCharCode(...header.slice(0, 4));
  const format = String.fromCharCode(...header.slice(8, 12));
  if (!/\.wave?$/i.test(file.name) || !['RIFF', 'RIFX', 'RF64'].includes(container) || format !== 'WAVE') {
    throw Error('请选择同一材料的 WAV 录音文件。');
  }
}

function sec(value) { return numberText(value,2); }

function SampleReport({row,material,onEdit,comparison,onWordFeedback,canAsk,disabled=false,feedbackRef}) {
  const analysis = row.analysis;
  const audio = useRef(null);
  const [url,setUrl] = useState('');
  const [selected,setSelected] = useState(0);
  const [editing,setEditing] = useState(false);
  const [decoded,setDecoded] = useState(null);
  const [failure,setFailure] = useState('');
  const editorFeedback = useRef(null);
  // 只在点击反馈时读取，避免把频繁变化的波形选区存入会话记录。
  useImperativeHandle(feedbackRef, () => () => ({
    stage: editing ? 'boundary-editor' : 'review',
    ...(analysis?.syllables?.[selected] ? {selectedWord:selected+1} : {}),
    ...(failure ? {message:'录音回放或波形读取失败。'} : {}),
    ...editorFeedback.current
  }), [analysis, editing, selected, failure]);
  const clip = useVoiceSegmentPlayer(row.blob, audio, setFailure);
  const prepareClip = clip.prepare;
  useEffect(() => {
    if (!row.blob) return;
    const objectUrl = URL.createObjectURL(row.blob);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [row.blob]);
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
  useEffect(() => {
    if (!editing) return;
    let cancelled = false;
    prepareClip().then(data => {
      if (!cancelled) setDecoded(data);
    }).catch(e => {
      if (!cancelled) { setFailure(e.message || '无法读取录音波形。'); setEditing(false); }
    });
    return () => { cancelled = true; };
  }, [editing, prepareClip]);
  function closeEditor() {
    clip.stop();
    setEditing(false);
    setDecoded(null);
  }
  return <div className="space-y-3">
    {url && <audio controls ref={audio} src={url} className="w-full" aria-label="回放本次录音"
      onPlay={clip.stop} />}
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
          onClick={() => {setSelected(i); clip.play(s.startSec,s.endSec);}}>{s.char}</button>)}</div>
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
      {material.syllables?.length > 1 && row.blob && !editing &&
        <button type="button" className={button} disabled={disabled} onClick={() => { clip.stop(); setFailure(''); setEditing(true); }}>手动校准字界</button>}
      {editing && (decoded ? <VoiceWaveformEditor decoded={decoded} syllables={material.syllables} feedbackRef={editorFeedback}
        initialSelected={selected} initialBounds={analysis.syllables} guides={analysis.alignment.candidateBoundarySec} clip={clip} disabled={disabled}
        onSave={async (bounds, data, index) => { await onEdit(row, bounds, data); setSelected(index); closeEditor(); }}
        onCancel={closeEditor} /> : <p role="status">正在读取本机录音波形…
          <button type="button" className={button} onClick={closeEditor}>取消</button></p>)}
    </>}
    {row.error && <p role="alert">{row.error}</p>}
    {failure && <p role="alert">{failure}</p>}
  </div>;
}

export default function VoiceAssistantCapture(props) {
  if (props.flow.skill === 'interactive_practice' && modeOf(props.flow.exercise) === 'breathing') {
    return <BreathingPractice {...props}/>;
  }
  return <RecordedPractice {...props}/>;
}

function RecordedPractice({flow,attempts,onAttempt,onCommit,onAsk,onAskWord,onRecommend,onEffortChange,recommendationCost,busy,onClose,onFeedback}) {
  const test = flow.skill === 'interactive_test';
  const practice = flow.skill === 'interactive_practice';
  const rows = attempts.filter(r=>r.sessionId === flow.sessionId && r.itemId === flow.itemId);
  const mode = practice ? modeOf(flow.exercise) : '';
  const scale = mode === 'scale', onset = mode === 'onset';
  const direction = flow.exercise?.direction || 'both';
  const offsets = intervals(direction);
  const scaleBaseRow = rows.filter(r => r.guided?.mode === 'scale' && r.guided.step === 0).at(-1);
  const base = stepPitch(scaleBaseRow);
  const scaleRows = offsets.map((_, i) => i === 0 ? scaleBaseRow : rows.filter(r => r.guided?.step === i &&
    r.guided.mode === 'scale' && r.guided.anchor === scaleBaseRow?.id).at(-1));
  const measured = scaleRows.map(stepPitch);
  const targets = offsets.map(offset => pitchTarget(base, offset));
  const onsetRows = [0,1].map(i=>rows.filter(r=>r.guided?.mode==='onset' && r.guided.step===i).at(-1));
  const [tonePlaying,setTonePlaying] = useState(false);
  const [step,setStep] = useState(() => {
    if (scale) { const i=measured.findIndex(hz=>hz===null); return i<0?offsets.length-1:i; }
    if (onset) return onsetRows[0]?.analysis?.quality.usable ? 1 : 0;
    if (!test) return 0;
    const missing = TEST.findIndex(id => !rows.some(r=>r.materialId===id && r.analysis?.quality.usable));
    return missing < 0 ? TEST.length-1 : missing;
  });
  const [working,setWorking] = useState(false);
  const [recorderBusy,setRecorderBusy] = useState(false);
  const [effort,setEffort] = useState(flow.effort || 'unknown');
  const [preference,setPreference] = useState('unsure');
  const [reports,setReports] = useState({});
  const [error,setError] = useState('');
  const alive = useRef(true);
  const pending = useRef(null);
  const locked = useRef(false);
  const reportFeedback = useRef(null);
  const references = useRef(new Map());
  useEffect(() => {alive.current = true;return () => {alive.current = false;pending.current?.abort();};},[]);
  const materialId = test ? TEST[step] : flow.exercise?.materialId || 'wuxi';
  const material = VOICE_MATERIALS.find(m=>m.id===materialId);
  const matching = rows.filter(r=>r.materialId===materialId && (!scale && !onset ||
    (r.guided?.step===step && r.guided.mode===mode && (!scale || step===0 || r.guided.anchor===scaleBaseRow?.id))));

  const current = matching.at(-1);
  const previous = matching.filter(r=>r.analysis?.quality.usable && r.id !== current?.id).at(-1);
  const usable = current?.analysis?.quality.usable === true;
  const askLocation = practice && vibrationCards.has(flow.exercise?.id);
  const askTimbre = practice && (askLocation || timbreCards.has(flow.exercise?.id));
  const selfReport = reports[current?.id];
  const reported = selfReportText(selfReport);
  function editReport(name,value) {
    const id = current.id;
    setReports(all => ({...all,[id]:{...all[id],[name]:value}}));
  }
  const complete = scale ? measured.every(Number.isFinite) : onset ? onsetRows.every(r=>r?.analysis?.quality.usable) : test ? TEST.every(id=>rows.some(r=>r.materialId===id && r.analysis?.quality.usable)) : usable;
  const stop = ['high','pain'].includes(effort);
  const disabled = busy || working || recorderBusy || tonePlaying;
  /** 麦克风录音和用户选取的同句 WAV 共用解码、分析与本机回放流程。 */
  async function analyzeRecording(blob, source = 'microphone') {
    const importing = source === 'local_import';
    if (!blob || locked.current || (importing && disabled)) return;
    const row = {id:crypto.randomUUID(),sessionId:flow.sessionId,itemId:flow.itemId,materialId,
      createdAt:new Date().toISOString(),source,blob,status:'analyzing',
      ...((scale || onset) ? { guided: { mode, version:GUIDED_VERSION, step, ...(scale && step>0 ? {anchor:scaleBaseRow.id, targetHz:targets[step]} : {}) } } : {})};
    locked.current = true;const controller = new AbortController();pending.current = controller;setWorking(true);setError('');
    let added = !importing;
    if (added) onAttempt(row);
    try {
      if (importing) await checkWaveFile(blob);
      const {pcm,rate} = await decodeMono(blob);
      if (!alive.current) return;
      if (importing) { onAttempt(row); added = true; }
      const reference = references.current.get(materialId);
      const analysis = await analyzeVoiceSampleInWorker(pcm,rate,materialId,reference ? {reference} : {},controller.signal);
      const guided = onset ? {...row.guided, riseMs:analysis.quality.usable ? onsetRiseMs(pcm,rate) : null} : row.guided;
      if (alive.current) onAttempt({...row,...(guided?{guided}:{}),analysis,status:analysis.quality.usable ? 'analyzed' : 'low_quality'});
    } catch(e) {
      if (alive.current) {
        const message = e.message || '无法读取这份音频。';
        if (added) onAttempt({...row,status:'failed',error:message});
        else setError(message);
      }
    } finally {locked.current=false;if(alive.current)setWorking(false);}
  }
  async function edit(row,bounds,{pcm,rate}) {
    if (locked.current || disabled) throw Error('请先完成当前录音或处理任务。');
    locked.current=true;setWorking(true);
    const controller=new AbortController();pending.current=controller;
    try{
      const analysis=await analyzeVoiceSampleInWorker(pcm,rate,row.materialId,{manualBounds:bounds},controller.signal);
      if(!alive.current)return;
      references.current.set(row.materialId,{samples:pcm,sampleRate:rate,materialId:row.materialId,bounds});
      onAttempt({...row,analysis,manualBounds:bounds,status:analysis.quality.usable?'analyzed':'low_quality'});
    }finally{locked.current=false;if(alive.current)setWorking(false);}
  }
  function askCoach() {
    if (!usable || disabled || stop) return;
    if ((scale || onset) && onAskWord) {
      const effortText={unknown:'未填写',easy:'轻松',some:'稍费力',high:'很费力',pain:'疼痛'}[effort];
      const prefText={unsure:'未定',previous:'更喜欢上一遍',current:'更喜欢本遍',same:'差不多'}[preference];
      let detail;
      if (scale) {
        const delta=pitchError(measured[step],targets[step]);
        detail='第 '+(step+1)+' 音（相对起音 '+offsets[step]+' 半音）。';
        if (Number.isFinite(base)) detail+='我的舒适起音 '+numberText(base,1)+' Hz。';
        if (step>0 && Number.isFinite(targets[step])) detail+='本步目标 '+numberText(targets[step],1)+' Hz。';
        detail+=Number.isFinite(measured[step])?'本步可信帧基频中位数 '+numberText(measured[step],1)+' Hz。':'本步缺少充分覆盖的可信音高。';
        if (step>0 && Number.isFinite(delta)) detail+='实测减去目标为 '+numberText(delta,1)+' 半音。';
      } else {
        const rise=current.guided?.riseMs, first=onsetRows[0]?.guided?.riseMs;
        detail=step===0?'第一遍自然起音。':'第二遍顺着气流轻松起音。';
        detail+=Number.isFinite(rise)?'本遍元音开头电平从局部参照的 10% 升至 90% 约用 '+rise+' 毫秒。':'本遍起始电平上升段缺测。';
        if (step===1 && Number.isFinite(first)) detail+='第一遍约 '+first+' 毫秒。';
        const periodicity=current.analysis.syllables?.[0]?.periodicity;
        if (Number.isFinite(periodicity)) detail+='元音可信帧的周期性中位数 '+numberText(periodicity,2)+'。';
      }
      onAskWord('我正在练「'+flow.exercise.title+'」。'+detail+'我的费力度：'+effortText+'；回听偏好：'+prefText+
        '。测量版本 '+GUIDED_VERSION+' / '+current.analysis.algorithmVersion+'。请给一个下次可尝试的调整和回听办法。');
      return;
    }
    onAsk({materialId,algorithmVersion:current.analysis.algorithmVersion,current:measuredEvidence(current.analysis),
      ...(previous ? {previous:measuredEvidence(previous.analysis)} : {})},{effort,preference,...(reported ? {selfReport} : {})});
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
    const guided = scale ? {mode, version:GUIDED_VERSION, direction, baseHz:base, targetsHz:targets, measuredHz:measured,
      completedSteps:measured.filter(Number.isFinite).length, semitonesFromTarget:measured.map((v,i)=>pitchError(v,targets[i]))} :
      onset ? {mode,version:GUIDED_VERSION,completedSteps:onsetRows.filter(r=>r?.analysis?.quality.usable).length,
        riseMs:onsetRows.map(r=>r?.guided?.riseMs ?? null),
        periodicity:onsetRows.map(r=>r?.analysis?.syllables?.[0]?.periodicity ?? null)} : undefined;
    const completedRows = rows.map(row => selfReportText(reports[row.id]) ? {...row,selfReport:reports[row.id]} : row);
    try {setError('');await onCommit({flow,rows:completedRows,effort,preference,interrupted:stop,
      ...(reported ? {selfReport} : {}),...(guided ? {guided} : {})});}
    catch(e){setError(e.message);}
  }
  const title = test ? '交互式嗓音测试' : practice ? flow.exercise.title : '一句话嗓音分析';
  /** 截取当前步骤和当前遍可见的诊断信息，避免采集历史录音、自评输入或异常载荷。 */
  function feedbackForCard() {
    const analysis = current?.analysis;
    const detail = reportFeedback.current?.() || {};
    const messages = [detail.message, error ? '本轮操作失败。' : '', current?.error ? '未能分析本次录音。' : '',
      analysis?.alignment?.reason, !stop && insight()].filter(Boolean);
    onFeedback({skill:flow.skill, title, ...(flow.exercise ? {exerciseId:flow.exercise.id} : {}),
      materialId, step:step+1, attemptCount:rows.length, stage:current ? 'review' : 'capture', ...detail,
      status:error ? 'failed' : recorderBusy ? 'recording' : working ? 'analyzing' : current?.status || 'idle',
      ...(analysis ? {algorithmVersion:analysis.algorithmVersion, alignmentStatus:analysis.alignment.status} : {}),
      ...(Array.isArray(analysis?.alignment?.candidateBoundarySec) ? {candidateBoundaryCount:analysis.alignment.candidateBoundarySec.length} : {}),
      ...(material?.syllables?.length ? {expectedBoundaryCount:material.syllables.length-1} : {}),
      ...(messages.length ? {message:messages.join(' ').slice(0,400)} : {})});
  }
  const feedbackButton = onFeedback && <button type="button" className={button} onClick={feedbackForCard}>反馈这张练习卡</button>;
  if (!material) return <p role="alert">此演练材料暂不可用。<button onClick={onClose}>返回</button>{feedbackButton}</p>;
  return <section className="vc-task-card space-y-4" aria-label="本轮声音任务">
    <div className="flex flex-wrap items-start justify-between gap-2"><div>
      <h2 className="text-xl font-semibold">{title}</h2>
      <p className="text-sm text-gray-600">{test ? '第 '+(step+1)+' / '+TEST.length+' 项' : '录制本轮声音'}</p></div>
      <button className={button} disabled={disabled} onClick={onClose}>返回对话</button></div>
    <p>{practice ? flow.exercise.cue : material.kind==='vowel' ? '用舒服的音高和音量持续发这个元音，然后停下。' : '请用日常的速度和音量读出这句话。'}</p>
    <p className="vc-task-material" aria-label="本步材料">{material.text}</p>
    {scale && !stop && <PitchSteps offsets={offsets} step={step} base={base} targets={targets} measured={measured}
      latest={current?.analysis} disabled={disabled} onStep={setStep} onPlaying={setTonePlaying}/>}
    {onset && !stop && <p className="rounded-xl bg-violet-50 p-4 text-center">{step===0 ?
      '第一遍：先留半秒安静，用平常说话的力度说一个「啊」。' :
      '第二遍：先留半秒安静，轻轻呼气，顺着气流用舒服的音高说「啊」。保持录音距离和音量相近。'}</p>}
    {flow.exercise?.id==='scale' && <Link to="/scale-practice" target="_blank" rel="noreferrer" className="text-violet-700 underline">打开音阶工具与示范音 ↗</Link>}
    {!stop && <fieldset disabled={busy || working || tonePlaying} className="space-y-2">
      <Recorder key={materialId+':'+step} onRecordingComplete={analyzeRecording} onBusyChange={setRecorderBusy} maxDurationSec={30}/>
    </fieldset>}
    {!test && !practice && !stop && <label className="block text-sm font-medium">
      导入同一材料的 WAV
      <input type="file" accept=".wav,.wave,audio/wav,audio/x-wav" disabled={disabled}
        className="mt-1 block w-full text-sm" onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file) void analyzeRecording(file, 'local_import');
        }} />
    </label>}
    {working && <p role="status">正在本机分析…</p>}
    {current && <SampleReport key={current.id} row={current} material={material} onEdit={edit} disabled={disabled} comparison={previous} feedbackRef={reportFeedback}
      onWordFeedback={onAskWord && (message=>onAskWord(reported ? message+' '+reported : message))} canAsk={!disabled && !stop}/>}
    {onset && usable && <OnsetObservation row={current} baseline={step===1?onsetRows[0]:null}/>}
    {onset && step===1 && onsetRows[0] && <details><summary>回听第一遍起音</summary><SampleReport row={onsetRows[0]} material={material} onEdit={edit} disabled={disabled}/></details>}
    {previous && <details><summary>回听上一遍</summary><SampleReport key={previous.id} row={previous} material={material} onEdit={edit} disabled={disabled}/>
      {selfReportText(reports[previous.id]) && <p className="text-sm">{selfReportText(reports[previous.id])}</p>}
    </details>}
    {current?.analysis && askTimbre && <fieldset className="space-y-2" disabled={disabled}>
      <legend className="text-sm font-semibold">这一遍的自评（选填）</legend>
      {askLocation && <label className="vc-task-field">发声时，哪里有振感？
        <select className="vc-task-select" value={selfReport?.vibrationLocation || ''}
          onChange={e=>editReport('vibrationLocation',e.target.value)}>
          <option value="">跳过</option>
          {Object.entries(VIBRATION_LOCATIONS).map(([value,label])=><option key={value} value={value}>{label}</option>)}
        </select>
      </label>}
      <label className="block text-sm">想保留的音色或回听感受
        <input className={field+' mt-1 block w-full'} maxLength={100} value={selfReport?.timbreNote || ''}
          placeholder={flow.exercise.id==='lightness' ? '例如，比上一遍轻一点，说起来也舒服' : '例如，希望换句话时也能保留这个明亮感'}
          onChange={e=>editReport('timbreNote',e.target.value)}/>
      </label>
    </fieldset>}
    {current?.analysis && <div className="rounded-lg bg-gray-50 p-3 space-y-2"><strong>本轮反馈</strong><p>{insight()}</p>
      {usable && !stop && (flow.forRecommendation ?
        <button type="button" className="btn-primary" disabled={disabled || !onRecommend}
          onClick={()=>onRecommend(current,previous,effort,preference)}>用这次测量推荐</button> :
        <button className={button} disabled={disabled} onClick={askCoach}>发送本轮实测，请模型给建议</button>)}
      <p className="text-xs text-gray-600">{flow.forRecommendation ?
        '点推荐会分享材料、测量摘要和已选自评，原始录音留在本机。'+(recommendationCost?'模型选卡消耗 '+recommendationCost+' 点。':'') :
        scale || onset ? '发送本步任务、所示测量和自评。原始音频留在本机。' : '这一步会发送所示材料、音高、电平、有声覆盖和自评，原始音频留在本机。'}</p>
    </div>}
    <div className="flex gap-3 flex-wrap">
      <label className="vc-task-field">费力度 <select className="vc-task-select" value={effort} onChange={e=>{setEffort(e.target.value);onEffortChange?.(e.target.value);}}>
        <option value="unknown">尚未选择</option><option value="easy">轻松</option><option value="some">稍费力</option><option value="high">很费力</option><option value="pain">疼痛</option></select></label>
      {(previous || (onset && step===1)) && <label className="vc-task-field">回听偏好 <select className="vc-task-select" value={preference} onChange={e=>setPreference(e.target.value)}>
        <option value="unsure">不确定</option><option value="previous">上一遍</option><option value="current">这一遍</option><option value="same">差不多</option></select></label>}
    </div>
    {stop && <p role="status">{insight()}</p>}
    {!stop && (scale || onset) && <div className="flex gap-2">
      {step>0 && <button type="button" className={button} disabled={disabled} onClick={()=>setStep(step-1)}>上一步</button>}
      {step<(scale?offsets.length-1:1) && <button type="button" className={button}
        disabled={disabled || (scale ? measured[step]===null : !usable)} onClick={()=>setStep(step+1)}>继续下一步</button>}
    </div>}
    {test && !stop && <div className="flex gap-2">
      <button className={button} disabled={!step || disabled} onClick={()=>setStep(step-1)}>上一项</button>
      {step<TEST.length-1 && <button className={button} disabled={!usable || disabled} onClick={()=>setStep(step+1)}>继续下一项</button>}
    </div>}
    {(complete || stop) && <button className="btn-primary" disabled={disabled} onClick={save}>{stop?'结束并记录感受':test?'完成并保存测试事件':'完成并保存本次事件'}</button>}
    {error && <p role="alert">{error}</p>}
    {feedbackButton}
  </section>;
}
