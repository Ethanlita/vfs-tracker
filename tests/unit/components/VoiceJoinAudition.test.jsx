import {describe,expect,it,vi} from 'vitest';
import {fireEvent,render,screen,waitFor} from '@testing-library/react';
import VoiceJoinAudition from '../../../src/components/VoiceJoinAudition.jsx';

/** 回放替身记录实际传入的原始录音时间；无需在测试机上打开音频设备。 */
function audition(props={}) {
  const clip={play:vi.fn(),stop:vi.fn()};
  const onChange=vi.fn();
  render(<VoiceJoinAudition group={{startSec:1,endSec:1.7,suggestedSplitSec:1.31}}
    chars={['给','我']} decoded={{pcm:new Float32Array(16000*2),rate:16000}}
    clip={clip} onChange={onChange} {...props}/>);
  return {clip,onChange};
}

describe('连读字界试听',()=>{
  it('放大后移动切点，回听仍播放原始外界内的左右两段和整组',async ()=>{
    const {clip,onChange}=audition();
    const slider=screen.getByRole('slider');
    fireEvent.click(screen.getByRole('button',{name:'4×'}));
    expect(Number(slider.max)-Number(slider.min)).toBeLessThan(180);
    fireEvent.change(slider,{target:{value:'1308'}});
    fireEvent.keyDown(slider,{key:'ArrowLeft',shiftKey:true});
    expect(slider).toHaveAttribute('aria-valuetext','1.298 秒');
    for(const name of ['听「给」','听「我」','听整组']) fireEvent.click(screen.getByRole('button',{name}));
    expect(clip.play.mock.calls).toEqual([[1,1.298],[1.298,1.7],[1,1.7]]);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button',{name:'确认这处字界'}));
    await waitFor(()=>expect(onChange).toHaveBeenCalledWith(1.298));
  });
  it('缺少建议时先提供整组回听，只有明确手动放置才出现切点',()=>{
    const {onChange}=audition({group:{startSec:1,endSec:1.7}});
    expect(screen.queryByRole('slider')).toBeNull();
    fireEvent.click(screen.getByRole('button',{name:'手动放置试听切点'}));
    expect(screen.getByRole('slider')).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button',{name:'保留整组'}));
    expect(screen.queryByRole('slider')).toBeNull();
  });
  it('旧标记可撤销，错误会保留试听位置以便重试',async ()=>{
    const save=vi.fn().mockRejectedValueOnce(Error('当前正在处理录音')).mockResolvedValueOnce();
    audition({confirmed:1.299,onChange:save});
    expect(screen.getByRole('button',{name:'更新字界'})).toBeDisabled();
    const undo=screen.getByRole('button',{name:'撤销确认'});
    fireEvent.click(undo);
    expect(await screen.findByRole('alert')).toHaveTextContent('当前正在处理录音');
    expect(screen.getByRole('slider')).toHaveValue('1299');
    fireEvent.click(undo);
    await waitFor(()=>expect(save.mock.calls).toEqual([[null],[null]]));
  });
});
