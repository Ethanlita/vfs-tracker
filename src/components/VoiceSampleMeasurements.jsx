import './VoiceSampleMeasurements.css';

/** 只在获得数值时显示单位，缺测与真实的零值分别呈现。 */
function Reading({value, digits = 0, unit}) {
  if (!Number.isFinite(value)) return <span className="vc-reading-missing">未测得</span>;
  return <>{value.toFixed(digits)}{unit && <small> {unit}</small>}</>;
}

/** 整段测量以同一视觉层级呈现，移动端按容器宽度分行。 */
export function RecordingMeasurements({analysis}) {
  const {summary, quality} = analysis;
  const coverage = Number.isFinite(quality.voicedCoverage) ? 100 * quality.voicedCoverage : null;
  return <section className="vc-sample-summary" aria-label="整段录音的测量">
    <h3>本轮实测</h3>
    <dl className="vc-sample-metrics">
      <div><dt>可信帧基频中位数</dt><dd><Reading value={summary.medianF0Hz} unit="Hz"/></dd></div>
      <div><dt title="可信有声帧占有效声音时长的比例，排除静音">有声覆盖（有效段）</dt><dd><Reading value={coverage} unit="%"/></dd></div>
      <div><dt>录音相对电平</dt><dd><Reading value={summary.rmsDbfs} digits={1} unit="dBFS"/></dd></div>
      <div><dt>最长连续有声</dt><dd><Reading value={summary.longestVoicedSec} digits={2} unit="秒"/></dd></div>
    </dl>
  </section>;
}

const binLabels = ['0–20%', '20–40%', '40–60%', '60–80%', '80–100%'];

/** 在真实时间位置展示五个分箱，空箱不参与计算，也不与相邻音高相连。 */
function ToneContour({contour}) {
  if (!contour?.some(Number.isFinite)) return <p className="vc-measure-note">此字没有可显示的基频轨迹。</p>;
  return <table className="vc-tone-contour">
    <caption>基频轨迹（字首至字尾，Hz）</caption>
    <thead><tr>{binLabels.map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
    <tbody><tr>{binLabels.map((label, i) => <td key={label}><Reading value={contour[i]}/></td>)}</tr></tbody>
  </table>;
}

/** 解释逐字测量的可用范围；历史测量没有原因字段时保留中性提示。 */
function missingPitchNote(syllable) {
  switch (syllable.pitchEvidence?.reason) {
    case 'clipped': return '该字范围内有削波，无法可靠估计基频。';
    case 'window_too_short': return '字界之间可用于测量基频的时间太短。可回听核对起止位置。';
    case 'no_active_signal': return '该字范围内没有足够的有效声音。可回听核对起止位置。';
    case 'insufficient_voicing': return '该字范围内连续的可信有声帧不足。可回听核对起止位置。';
    default: return '此次分析未能可靠估计这个字的基频。可回听核对起止位置。';
  }
}

/** 字级读数与整段统计分开，谱峰独立缺测时只呈现通过筛选的值。 */
export function SyllableMeasurements({syllable}) {
  const formants = ['f1Hz', 'f2Hz', 'f3Hz'];
  const hasFormants = formants.some(key => Number.isFinite(syllable[key]));
  return <section className="vc-word-measurements" aria-label={'「'+syllable.char+'」的测量'}>
    <header>
      <strong>「{syllable.char}」</strong>
      {Number.isFinite(syllable.startSec) && Number.isFinite(syllable.endSec) &&
        <span>{syllable.startSec.toFixed(2)}–{syllable.endSec.toFixed(2)} 秒</span>}
    </header>
    <dl className="vc-word-values">
      <div><dt>本字基频</dt><dd><Reading value={syllable.medianF0Hz} unit="Hz"/></dd></div>
      <div><dt>相对电平</dt><dd><Reading value={syllable.rmsDbfs} digits={1} unit="dBFS"/></dd></div>
    </dl>
    {!Number.isFinite(syllable.medianF0Hz) && <p className="vc-measure-note">{missingPitchNote(syllable)}</p>}
    <details className="vc-word-spectra">
      <summary>声调曲线与谱特征</summary>
      <ToneContour contour={syllable.f0ContourHz}/>
      <dl className="vc-spectral-values">
        <div><dt>共振峰</dt><dd>{hasFormants
          ? formants.map((key, i) => <span key={key}>F{i+1} <Reading value={syllable[key]} unit="Hz"/></span>)
          : '未测得稳定谱峰'}</dd></div>
        <div><dt>高低频带能量比</dt><dd><Reading value={syllable.highLowBandDb} digits={1} unit="dB"/></dd></div>
        <div><dt>周期性</dt><dd><Reading value={syllable.periodicity} digits={2}/></dd></div>
      </dl>
      {(hasFormants || Number.isFinite(syllable.highLowBandDb) || Number.isFinite(syllable.periodicity)) &&
        <p className="vc-measure-note">谱特征适合比较相同录音条件下的同一个字。判断声带闭合或鼻腔位置需要其他依据。</p>}
    </details>
  </section>;
}
