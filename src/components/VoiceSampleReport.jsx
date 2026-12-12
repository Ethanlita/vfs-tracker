import { useEffect, useImperativeHandle, useRef, useState } from 'react';
import { useVoiceSegmentPlayer } from '../hooks/useVoiceSegmentPlayer.js';
import { numberText, reviewableTake } from './VoiceAssistantSkills.js';
import { RecordingMeasurements, SyllableMeasurements } from './VoiceSampleMeasurements.jsx';
import PracticeWaveform, { wordTint } from './PracticeWaveform.jsx';
import VoiceJoinAudition from './VoiceJoinAudition.jsx';
import VoiceWaveformEditor from './VoiceWaveformEditor.jsx';

const button = 'rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm hover:bg-gray-50 disabled:opacity-50';

function sec(value) { return numberText(value,2); }

/** 在同一录音时钟上回听可定位的字或连读组，校准和同字比较均沿用原文字序。 */
export default function VoiceSampleReport({row,material,onEdit,comparison,onWordFeedback,canAsk,disabled=false,feedbackRef,initialSelected=0,renderAlignmentControl}) {
  const analysis = row.analysis;
  const audio = useRef(null);
  const [url,setUrl] = useState('');
  const [selected,setSelected] = useState(initialSelected);
  const [editing,setEditing] = useState(false);
  const [decoded,setDecoded] = useState(null);
  const [failure,setFailure] = useState('');
  const editorFeedback = useRef(null);
  const words = (analysis?.syllables ?? []).map((word,i) => ({...word, wordIndex:word.wordIndex ?? i}));
  const units = [...words, ...(analysis?.wordGroups ?? [])].sort((a,b) => a.wordIndex-b.wordIndex);
  const currentUnit = units.find(unit => unit.wordIndex === selected);
  const syllable = currentUnit?.char ? currentUnit : null;
  const reviewed = analysis?.alignment?.reviewedSplits ?? [];
  const accepted = reviewed.find(r => selected === r.wordIndex || selected === r.wordIndex+1);
  const pair = accepted && [accepted.wordIndex,accepted.wordIndex+1].map(i => words.find(w => w.wordIndex===i));
  const modelPair = analysis?.alignment.hybrid?.pairs.find(r => selected === r.wordIndex || selected === r.wordIndex+1);
  const join = currentUnit?.wordCount === 2 ? currentUnit : modelPair ?? (pair?.every(Boolean) ? {
    wordIndex:accepted.wordIndex,startSec:pair[0].startSec,endSec:pair[1].endSec
  } : null);
  const hasSelectedWord = Boolean(syllable);
  // 只在点击反馈时读取，避免把频繁变化的波形选区存入会话记录。
  useImperativeHandle(feedbackRef, () => () => ({
    stage: editing ? 'boundary-editor' : 'review',
    ...(hasSelectedWord ? {selectedWord:selected+1} : {}),
    ...(failure ? {message:'录音回放或波形读取失败。'} : {}),
    ...editorFeedback.current
  }), [hasSelectedWord, editing, selected, failure]);
  const clip = useVoiceSegmentPlayer(row.blob, audio, setFailure);
  const prepareClip = clip.prepare;
  useEffect(() => {
    if (!row.blob) return;
    const objectUrl = URL.createObjectURL(row.blob);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [row.blob]);
  const earlier = comparison?.analysis?.materialId === analysis?.materialId ?
    comparison?.analysis?.syllables?.find((word,i) => (word.wordIndex ?? i) === selected) : null;
  function wordSummary(s) {
    const fields=[];
    if(Number.isFinite(s.medianF0Hz))fields.push('基频中位数 '+numberText(s.medianF0Hz)+' Hz');
    if(Number.isFinite(s.rmsDbfs))fields.push('相对电平 '+numberText(s.rmsDbfs,1)+' dBFS');
    for (const [key,label] of [['f1Hz','F1'],['f2Hz','F2'],['f3Hz','F3']]) {
      if (Number.isFinite(s[key])) fields.push(label+' '+numberText(s[key])+' Hz');
    }
    if (Number.isFinite(s.highLowBandDb)) fields.push('高低频带能量比 '+numberText(s.highLowBandDb,1)+' dB');
    if (Number.isFinite(s.periodicity)) fields.push('周期性 '+numberText(s.periodicity,2));
    const contour=s.f0ContourHz || [];
    if(contour.some(Number.isFinite))fields.push('字首至字尾五段基频（Hz） '+contour.map(value=>Number.isFinite(value) ? numberText(value) : '未测得').join('、'));
    return fields.join('，') || '本字可用测量不足';
  }
  const hasAnalysis = Boolean(analysis);
  useEffect(() => {
    if (!row.blob || !hasAnalysis) return;
    let cancelled = false;
    prepareClip().then(data => {
      if (!cancelled) setDecoded(data);
    }).catch(e => {
      if (!cancelled) { setFailure(e.message || '无法读取录音波形。'); setEditing(false); }
    });
    return () => { cancelled = true; };
  }, [row.blob, hasAnalysis, prepareClip]);
  function closeEditor() {
    clip.stop();
    setEditing(false);
  }
  function playWord(word) {
    setSelected(word.wordIndex);
    clip.play(word.startSec, word.endSec);
  }
  /** 确认或撤销当前组的内部字界，其他字组的确认继续保留。 */
  async function changeJoin(timeSec) {
    const splits = reviewed.filter(item => item.wordIndex !== join.wordIndex);
    if (timeSec !== null) splits.push({wordIndex:join.wordIndex,timeSec});
    await onEdit(row,{reviewedSplits:splits},decoded);
    setSelected(join.wordIndex);
  }
  function openEditor() {
    clip.stop();
    setFailure('');
    setEditing(true);
  }
  return <div className="space-y-3">
    {url && <audio controls ref={audio} src={url} className="w-full" aria-label="回放本次录音"
      onPlay={clip.stop} />}
    {analysis && <>
      <RecordingMeasurements analysis={analysis}/>
      {decoded && !editing && <PracticeWaveform decoded={decoded} analysis={analysis} units={units} selected={selected} onSelect={playWord}/>}
      {!editing && renderAlignmentControl?.(decoded)}
      {analysis.quality.flags.length > 0 && <p className="text-sm text-amber-800">{analysis.quality.flags.join(' · ')}</p>}
      {units.length > 0 && <div>
        <p className="text-sm text-gray-600">{analysis.alignment.status === 'manual' ? '已手动标记每个字。' : analysis.alignment.status === 'partial' ? '带斜纹的几个字连在一起，点选可听整组。其余的字可以单独回听。' : '以下是估算字界，点字回听核对。'}</p>
        {analysis.alignment.reviewBoundaryIndices?.length > 0 && <p className="text-sm text-gray-600">
          连读处可优先核对{analysis.alignment.reviewBoundaryIndices.map(i => '「'+material.syllables[i-1].char+'｜'+material.syllables[i].char+'」').join('、')}。
        </p>}
        <div className="vc-word-buttons my-2 flex flex-wrap gap-1">{units.map(unit => <button type="button" key={unit.wordIndex}
          className={button} style={wordTint(unit.wordIndex)} data-joined={Boolean(unit.wordCount)} aria-pressed={unit.wordIndex === selected}
          aria-label={unit.wordCount ? '连读回听 '+unit.text : '试听第 '+(unit.wordIndex+1)+' 字 '+unit.char}
          onClick={() => playWord(unit)}>{unit.text ?? unit.char}</button>)}</div>
        {units.length > 1 && row.blob && !editing && <button className={button} type="button"
          onClick={() => clip.playing ? clip.stop() : clip.playSequence(units, setSelected)}>
          {clip.playing ? '停止回听' : analysis.alignment.status === 'partial' ? '按顺序回听' : '逐字回听'}
        </button>}
        {currentUnit?.wordCount && <div className="space-y-2 text-sm">
          <p>「{currentUnit.text}」的连读范围为 {sec(currentUnit.startSec)}–{sec(currentUnit.endSec)} 秒。组内字界待核对。</p>
        </div>}
        {decoded && join && !editing && <VoiceJoinAudition key={[row.id,join.wordIndex,join.suggestedSplitSec,accepted?.timeSec].join(':')}
          group={join} chars={material.syllables.slice(join.wordIndex,join.wordIndex+2).map(s=>s.char)}
          decoded={decoded} clip={clip} confirmed={accepted?.timeSec} disabled={disabled} onChange={changeJoin}/>}
        {currentUnit?.wordCount && row.blob && !editing && <details className="text-sm">
          <summary>核对整句字界</summary>
          <button type="button" className={button} disabled={disabled} onClick={openEditor}>编辑整句字界</button>
        </details>}
        {syllable && <SyllableMeasurements syllable={syllable}/>}
        {syllable && <div className="space-y-2">
          {earlier && <p className="text-sm">上一遍同一个「{syllable.char}」：{wordSummary(earlier)}。</p>}
          {onWordFeedback && (analysis.alignment.status==='manual' || accepted) && reviewableTake(analysis) && <button className={button} disabled={!canAsk} onClick={()=>{
              const first=earlier && comparison?.analysis?.alignment?.status==='manual' ? '；上一遍同字：'+wordSummary(earlier) : '';
              const scope=accepted ? '我已回听确认这两个连读字的内部切点，字组外侧为估算范围。材料「' : '我核对了「';
              onWordFeedback(scope+material.text+'」第 '+(selected+1)+' 个字「'+syllable.char+
                '」（'+sec(syllable.startSec)+'–'+sec(syllable.endSec)+' 秒），这遍：'+wordSummary(syllable)+first+
                '。请点评我说这个字时的嗓音，用实测说明一个可改善的地方，给一个小练习和回听时可以核对的变化。');
            }}>发送已核对的「{syllable.char}」实测，请模型点评</button>}
          {row.blob && !editing && (analysis.quality.signalUsable ?? analysis.quality.usable) && material.syllables?.length > 1 &&
              <details className="text-sm"><summary>核对这个字的范围</summary>
                <p>如果回听片段切到了相邻的字，可以调整起止位置。</p>
                <button type="button" className={button} disabled={disabled} onClick={openEditor}>核对或调整字界</button>
              </details>}
        </div>}
      </div>}
      {!units.length && analysis.replaySegments?.length > 0 && <div className="vc-word-buttons my-2 flex flex-wrap gap-1" role="group" aria-label="按时间回听活动区段">
        <p className="w-full text-sm text-gray-600">这些时间段按声音活动划分，一段里可能连着几个字。点时间可以回听。</p>
        {analysis.replaySegments.map((seg,i) => <button type="button" className={button} key={seg.startSec}
          aria-label={'回听区段 '+(i+1)+'，'+sec(seg.startSec)+' 至 '+sec(seg.endSec)+' 秒'} onClick={()=>clip.play(seg.startSec, seg.endSec)}>
          {sec(seg.startSec)}–{sec(seg.endSec)} 秒</button>)}
      </div>}
      {!units.length && <p className="text-sm text-gray-600">{analysis.alignment.reason}</p>}
      {analysis.alignment.status === 'unavailable' && (analysis.quality.signalUsable ?? analysis.quality.usable) && material.syllables?.length > 1 && row.blob && !editing &&
        <button type="button" className={button} disabled={disabled} onClick={openEditor}>手动校准字界</button>}
      {editing && (decoded ? <VoiceWaveformEditor decoded={decoded} syllables={material.syllables} feedbackRef={editorFeedback}
        initialSelected={selected} initialBounds={material.syllables.map((_,i) => words.find(word => word.wordIndex === i))} guides={analysis.alignment.candidateBoundarySec} clip={clip} disabled={disabled}
        onSave={async (bounds, data, index) => { await onEdit(row, {manualBounds:bounds}, data); setSelected(index); closeEditor(); }}
        onCancel={closeEditor} /> : <p role="status">正在读取本机录音波形…
          <button type="button" className={button} onClick={closeEditor}>取消</button></p>)}
    </>}
    {row.error && <p role="alert">{row.error}</p>}
    {failure && <p role="alert">{failure}</p>}
  </div>;
}
