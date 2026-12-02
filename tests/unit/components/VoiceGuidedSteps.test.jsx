import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import VoiceAssistantCapture from '../../../src/components/VoiceAssistantCapture.jsx';

vi.mock('../../../src/components/Recorder.jsx',()=>({default:()=> <div>录音控件</div>}));
afterEach(cleanup);
const flow = {sessionId:'s',itemId:'i',skill:'interactive_practice'};
function renderCard(exercise,attempts=[],onAskWord=vi.fn()) {
  const onCommit=vi.fn(async()=>{}), onAttempt=vi.fn();
  render(<MemoryRouter><VoiceAssistantCapture flow={{...flow,exercise}} attempts={attempts}
    onCommit={onCommit} onAttempt={onAttempt} onAskWord={onAskWord} onClose={()=>{}} busy={false}/></MemoryRouter>);
  return onCommit;
}
describe('guided practice tasks',()=>{
  it('records a completed breath practice as self-report without creating a recording',async()=>{
    const save=renderCard({id:'breathing',mode:'breathing',title:'基础呼吸'});
    expect(screen.queryByText('录音控件')).toBeNull();
    for(let i=0;i<3;i++)fireEvent.click(screen.getByRole('button',{name:'已完成这一步'}));
    expect(screen.getByRole('button',{name:'完成并保存本次事件'})).toBeDisabled();
    fireEvent.change(screen.getByLabelText('呼吸时的费力度'),{target:{value:'easy'}});
    await act(async()=>fireEvent.click(screen.getByRole('button',{name:'完成并保存本次事件'})));
    expect(save).toHaveBeenCalledWith(expect.objectContaining({rows:[],effort:'easy',interrupted:false,
      guided:expect.objectContaining({source:'self_report',completedSteps:3})}));
  });
  it('marks early breath interruption and does not count remaining steps',async()=>{
    const save=renderCard({id:'breathing',mode:'breathing',title:'基础呼吸'});
    fireEvent.change(screen.getByLabelText('呼吸时的费力度'),{target:{value:'high'}});
    fireEvent.click(screen.getByRole('button',{name:'结束并记录感受'}));
    await waitFor(()=>expect(save).toHaveBeenCalledWith(expect.objectContaining({interrupted:true,
      guided:expect.objectContaining({completedSteps:0})})));
  });
  it('compares observed onsets and includes both available rise times in the requested feedback',async()=>{
    const onAskWord=vi.fn();
    const trial=(step,riseMs)=>({id:'onset-'+step,sessionId:'s',itemId:'i',materialId:'a',status:'analyzed',
      guided:{mode:'onset',step,riseMs}, analysis:{algorithmVersion:'test-v1',
        quality:{usable:true,pitchComparable:true,voicedCoverage:.9,flags:[]},summary:{medianF0Hz:180,rmsDbfs:-21,longestVoicedSec:.9},
        syllables:[],alignment:{reason:'单元音'}}});
    const save=renderCard({id:'closure',mode:'onset',materialId:'a',title:'轻松起音'},
      [trial(0,20),trial(1,60)],onAskWord);
    fireEvent.click(screen.getByRole('button',{name:'发送本轮实测，请模型给建议'}));
    expect(onAskWord.mock.calls[0][0]).toContain('约用 60 毫秒');
    expect(onAskWord.mock.calls[0][0]).toContain('第一遍约 20 毫秒');
    fireEvent.click(screen.getByRole('button',{name:'完成并保存本次事件'}));
    await waitFor(()=>expect(save).toHaveBeenCalledWith(expect.objectContaining({guided:expect.objectContaining({riseMs:[20,60]})})));
  });
  it('resumes at the next step and ignores observations from a former scale anchor',()=>{
    const measure=(id,step,hz,anchor)=>({id,sessionId:'s',itemId:'i',materialId:'scale',status:'analyzed',
      guided:{mode:'scale',step,anchor},analysis:{quality:{usable:true,pitchComparable:true},summary:{medianF0Hz:hz}}});
    renderCard({id:'scale-down',mode:'scale',direction:'down',materialId:'scale',title:'下行音阶'},
      [measure('old',0,250),measure('old-second',1,225,'old'),measure('new',0,180)]);
    expect(screen.getByText('第 2 音 · 向下 2 个半音')).toBeInTheDocument();
    expect(screen.getByText(/本步目标 160.4 Hz/)).toBeInTheDocument();
    expect(screen.getByRole('button',{name:'继续下一步'})).toBeDisabled();
    expect(screen.queryByRole('button',{name:'完成并保存本次事件'})).toBeNull();
  });
});
