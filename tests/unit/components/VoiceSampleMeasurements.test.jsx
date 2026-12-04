import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { RecordingMeasurements, SyllableMeasurements } from '../../../src/components/VoiceSampleMeasurements.jsx';

describe('录音和逐字测量', () => {
  it('保留整段基频和字内电平，并说明局部基频缺测的原因', () => {
    render(<>
      <RecordingMeasurements analysis={{ summary:{ medianF0Hz:270, rmsDbfs:-23.8, longestVoicedSec:0.40 }, quality:{ voicedCoverage:0.45 } }}/>
      <SyllableMeasurements syllable={{ char:'他', startSec:.01, endSec:.82, rmsDbfs:-21.0,
        pitchEvidence:{ reason:'insufficient_voicing' }, f0ContourHz:[null,null,null,null,null] }}/>
    </>);
    expect(within(screen.getByRole('region', { name:'整段录音的测量' })).getByText('270')).toBeInTheDocument();
    const word = within(screen.getByRole('region', { name:'「他」的测量' }));
    expect(word.getByText('-21.0')).toBeInTheDocument();
    expect(word.getByText(/连续的可信有声帧不足/)).toBeInTheDocument();
    expect(word.queryByText('270')).not.toBeInTheDocument();
    expect(word.getByText('此字没有可显示的基频轨迹。')).toBeInTheDocument();
    expect(word.getByText('未测得稳定谱峰')).toBeInTheDocument();
    expect(word.queryByText(/—/)).not.toBeInTheDocument();
  });

  it('部分音高分箱继续占据原时间位置，零值与缺失值分别展示', () => {
    const { container } = render(<SyllableMeasurements syllable={{ char:'市', startSec:2, endSec:2.5,
      medianF0Hz:263, rmsDbfs:-24, f0ContourHz:[null,270,null,256,null], f2Hz:1961,
      highLowBandDb:0, periodicity:.92 }}/>);
    const cells = [...container.querySelectorAll('td')];
    expect(cells.map(cell => cell.textContent)).toEqual(['未测得','270','未测得','256','未测得']);
    expect(screen.getByText('1961', {exact:false})).toBeInTheDocument();
    expect(screen.getByText('0.0')).toBeInTheDocument();
    expect(screen.queryByText(/可回听核对起止/)).not.toBeInTheDocument();
  });

  it('无诊断标记的历史记录显示中性说明；缺失的整段覆盖不会被显示成 0%', () => {
    const { container } = render(<>
      <RecordingMeasurements analysis={{ summary:{}, quality:{ voicedCoverage:null } }}/>
      <SyllableMeasurements syllable={{ char:'他' }}/>
    </>);
    expect(container.querySelector('.vc-sample-metrics').textContent).not.toMatch(/0|%|Hz|dBFS/);
    expect(screen.getByText(/此次分析未能可靠估计/)).toBeInTheDocument();
  });
});
