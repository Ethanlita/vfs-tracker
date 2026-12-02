import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import VoicePracticeReceipt from '../../../src/components/VoicePracticeReceipt.jsx';
import { buildVoicePracticeReceipt } from '../../../src/utils/voicePracticeReceipt.js';

afterEach(()=>{ cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function take(id,hz) {
  return {id,materialId:'i',blob:new Blob([id],{type:'audio/wav'}),
    analysis:{durationSec:1.2,summary:{medianF0Hz:hz,rmsDbfs:-20},quality:{usable:true,pitchComparable:true,voicedCoverage:.9},
      frames:[{private:'sensitive frame'}]},selfReport:{vibrationLocation:'lips',timbreNote:'喜欢这一遍'}};
}
function toggle(summary,expanded) {
  const details=summary.closest('details');
  details.open=expanded;
  fireEvent(details,new Event('toggle'));
}
describe('completed voice exercise receipt',()=>{
  it('opens distinct local A/B players on demand and stops playback when switching or collapsing',async()=>{
    const rows=[take('one',170),take('two',180)];
    const receipt=buildVoicePracticeReceipt({eventId:'evt-1',title:'轻哼',notes:'已保存',rows});
    expect(receipt.attemptIds).toEqual(['one','two']);
    expect(JSON.stringify(receipt)).not.toMatch(/"blob"|sensitive frame/);
    const create=vi.fn().mockReturnValueOnce('blob:one').mockReturnValueOnce('blob:two'), revoke=vi.fn();
    vi.stubGlobal('URL',class extends URL {static createObjectURL=create; static revokeObjectURL=revoke;});
    const pause=vi.spyOn(HTMLMediaElement.prototype,'pause').mockImplementation(()=>{});
    render(<VoicePracticeReceipt receipt={receipt} attempts={[...rows,take('outside',250)]}/>);
    const summary=screen.getByText('查看练习记录 · 轻哼');
    expect(create).not.toHaveBeenCalled();
    toggle(summary,true);
    const first=await screen.findByLabelText('第 1 遍 · 衣 A录音');
    const second=await screen.findByLabelText('第 2 遍 · 衣 B录音');
    expect(create.mock.calls.map(([blob])=>blob)).toEqual(rows.map(row=>row.blob));
    fireEvent.play(first); fireEvent.play(second);
    expect(pause.mock.instances).toContain(first);
    toggle(summary,false);
    expect(pause.mock.instances).toContain(second);
    await waitFor(()=>expect(revoke.mock.calls.flat()).toEqual(expect.arrayContaining(['blob:one','blob:two'])));
  });

  it('shows saved measurements and the user observation after reload, including the difference between zero and missing',async()=>{
    const row=take('one',180);
    row.analysis.quality.pitchComparable=false;
    row.analysis.quality.voicedCoverage=0;
    const receipt=JSON.parse(JSON.stringify(buildVoicePracticeReceipt({eventId:'evt-2',title:'元音',rows:[row]})));
    render(<VoicePracticeReceipt receipt={receipt} attempts={[]}/>);
    toggle(screen.getByText('查看练习记录 · 元音'),true);
    expect(await screen.findByText(/有声覆盖 0%/)).toBeInTheDocument();
    expect(screen.queryByText(/基频中位数/)).toBeNull();
    expect(screen.getByText(/本人自述.*唇边.*喜欢这一遍/)).toBeInTheDocument();
    expect(screen.getByText(/刷新后仍可查看/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/录音$/)).toBeNull();
  });

  it('displays a microphone-free receipt with no unavailable-audio warning',()=>{
    const receipt=buildVoicePracticeReceipt({eventId:'evt-3',title:'基础呼吸',notes:'已完成三步。',rows:[]});
    render(<VoicePracticeReceipt receipt={receipt} attempts={[]}/>);
    toggle(screen.getByText('查看练习记录 · 基础呼吸'),true);
    expect(screen.getByText('已完成三步。')).toBeInTheDocument();
    expect(screen.queryByText(/无法回放/)).toBeNull();
  });
});
