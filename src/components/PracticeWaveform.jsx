import { useMemo } from 'react';
import { waveformPath } from '../utils/voiceWaveform.js';

/** 同一个字在波形和回听按钮上使用相同颜色，文字和选中边框也可独立区分。 */
export function wordTint(index) {
  return { '--word-hue': (328 + index * 137) % 360 };
}

/** 在录音的原始时间轴叠加振幅、通过整段质量筛选的有声区间及能够定位的字。 */
export default function PracticeWaveform({decoded, analysis, units, selected, onSelect}) {
  const path = useMemo(() => waveformPath(decoded.pcm), [decoded.pcm]);
  const duration = decoded.pcm.length / decoded.rate;
  if (!(duration > 0)) return null;
  const {voicedRegions, alignment} = analysis;
  const offset = time => 100 * Math.min(1, Math.max(0, time / duration));
  const guides = units.length ? units.map(u=>u.suggestedSplitSec).filter(Number.isFinite) : alignment.candidateBoundarySec || [];
  return <figure className="vc-wave" aria-label="本次录音的波形与字界">
    <div className="vc-wave-plot">
      {units.map((word) => <button type="button" tabIndex={-1} aria-hidden="true" key={word.wordIndex}
        className="vc-wave-word" data-selected={word.wordIndex === selected} data-joined={Boolean(word.wordCount)} onClick={()=>onSelect(word)}
        style={{...wordTint(word.wordIndex), left:offset(word.startSec)+'%', width:(offset(word.endSec)-offset(word.startSec))+'%'}}>
        <span>{word.text ?? word.char}</span>
      </button>)}
      {guides.map((time,i) => <span className="vc-wave-guide" key={i} style={{left:offset(time)+'%'}}/>)}
      <svg viewBox="0 0 1000 100" preserveAspectRatio="none" role="img" aria-label="录音振幅">
        <path d="M0 50H1000" stroke="#aa9ea9" vectorEffect="non-scaling-stroke"/>
        <path d={path} fill="#504059"/>
      </svg>
      <div className="vc-wave-voicing" aria-hidden="true">{voicedRegions?.map(([start,end],i)=>
        <i key={i} style={{left:offset(start)+'%', width:(offset(end)-offset(start))+'%'}}/>)}</div>
    </div>
    <div className="vc-wave-times" aria-hidden="true">{[0,.25,.5,.75,1].map(f=><span key={f}>{(duration*f).toFixed(2)} 秒</span>)}</div>
    <figcaption>波形为录音振幅{voicedRegions && '，底部绿条标出检出可信基频的时段'}。
      {units.length ? (alignment.status==='manual' ? '色块为已校准的字，点字可回听。' : alignment.status==='partial' ? (guides.length ? '斜纹为连读组，组内虚线可点开试听。' : '斜纹色块可整组回听。') : '色块为估算字界，点字可回听。') :
        guides.length ? '虚线为候选字界。' : ''}</figcaption>
  </figure>;
}
