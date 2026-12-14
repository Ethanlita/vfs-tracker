import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import VoiceAssistantShare from '../../../src/components/VoiceAssistantShare.jsx';
import { submitAssistantFeedback } from '../../../src/utils/assistantFeedbackClient.js';
import { hybridReading } from '../../fixtures/hybrid-reading.mjs';
import { analyzeVoiceSample } from '../../../src/utils/voiceAssistantAcoustics.js';
import { summarizeVoiceAttempt } from '../../../src/hooks/useVoiceThreads.js';

vi.mock('../../../src/utils/assistantFeedbackClient.js',()=>({submitAssistantFeedback:vi.fn()}));
afterEach(cleanup);
beforeEach(()=>vi.resetAllMocks());

function mount(props={}) {
  const request=props.request || vi.fn();
  const context={toolCalls:[{name:'assistant.chat.result',data:{result:{trace:{sources:[{id:'source-1',excerpt:'声学实测'}]}}}}]};
  const clip=new Blob(['voice'],{type:'audio/wav'});
  render(<VoiceAssistantShare request={request} sessionId="session-123" makeSnapshot={()=>context}
    attempts={[{id:'clip-123',blob:clip,materialId:'map'}]} {...props}/>);
  return {request,context,clip};
}

describe('user feedback to the training development team',()=>{
  it.each([false,true])('反馈预览和提交均排除原始模型时间，保留本机微调依据（附录音 %s）',async audio=>{
    // 同一遍在录音摘要和工具历史各有一份，历史中还可能有更早的分析结果。
    const {pcm,rate,models}=hybridReading();
    const analysis=analyzeVoiceSample(pcm,rate,'wuxi',{modelTimes:models});
    const row=summarizeVoiceAttempt({id:'clip-123',analysis});
    const snapshot={recordings:[row],toolCalls:[{name:'audio.analyzed',data:row}]};
    submitAssistantFeedback.mockResolvedValueOnce({feedbackId:'receipt-123'});
    const {container}=render(<VoiceAssistantShare request={vi.fn()} sessionId="session-123"
      makeSnapshot={()=>snapshot} attempts={[{...row,blob:new Blob([pcm],{type:'audio/wav'})}]}/>);

    fireEvent.click(screen.getByRole('radio',{name:'还可以'}));
    if(audio) fireEvent.click(screen.getByRole('checkbox',{name:/段原始录音/}));
    fireEvent.click(screen.getByRole('button',{name:'预览提交内容'}));
    await screen.findByRole('heading',{name:'确认提交给开发团队的内容'});
    const preview=JSON.parse(container.querySelector('pre').textContent);
    fireEvent.click(screen.getByRole('checkbox',{name:/我同意提交/}));
    fireEvent.click(screen.getByRole('button',{name:'确认提交反馈'}));
    await screen.findByText(/receipt-123/);

    const draft=submitAssistantFeedback.mock.calls[0][1];
    expect(draft.context).toEqual(preview);
    expect(draft.recordings).toHaveLength(audio ? 1 : 0);
    for(const entry of [preview.recordings[0],preview.toolCalls[0].data]) {
      expect(entry.analysis.syllables).toHaveLength(10);
      expect(entry.analysis.alignment.hybrid).not.toHaveProperty('modelTimes');
    }
    expect(row.analysis.alignment.hybrid.modelTimes).toEqual(models);
  });

  it('previews the exact trace, preserves draft identity on retry and submits original clips only after both consents',async()=>{
    submitAssistantFeedback.mockRejectedValueOnce(new Error('请稍后重试')).mockResolvedValueOnce({feedbackId:'receipt-123'});
    const {request,context,clip}=mount();
    fireEvent.click(screen.getByRole('radio', { name: '还可以' }));
    fireEvent.click(screen.getByRole('checkbox',{name:/段原始录音/}));
    fireEvent.click(screen.getByRole('button',{name:'预览提交内容'}));
    await screen.findByRole('heading',{name:'确认提交给开发团队的内容'});
    expect(screen.getByRole('button',{name:'确认提交反馈'})).toBeDisabled();
    expect(submitAssistantFeedback).not.toHaveBeenCalled();
    context.toolCalls.length=0;
    fireEvent.click(screen.getByRole('checkbox',{name:/我同意提交/}));
    fireEvent.click(screen.getByRole('button',{name:'确认提交反馈'}));
    await screen.findByText('请稍后重试');
    fireEvent.click(screen.getByRole('button',{name:'确认提交反馈'}));
    await screen.findByText(/receipt-123/);
    const [first,second]=submitAssistantFeedback.mock.calls;
    expect(first[0]).toBe(request);
    expect(first[1].feedbackId).toBe(second[1].feedbackId);
    expect(second[1]).toMatchObject({sessionId:'session-123',rating:3,consent:{version:1,context:true,audio:true},
      recordings:[{id:'clip-123',blob:clip}],context:{toolCalls:[{data:{result:{trace:{sources:[{id:'source-1'}]}}}}]}});
    expect(request).not.toHaveBeenCalled();
  });

  it('handles missing audio, paginates and withdraws using the authorized delete operation',async()=>{
    const request=vi.fn(async (op,input)=>{
      if(op==='feedback.list')return input.cursor?{items:[{feedbackId:'feedback-b',status:'submitted'}]}:
        {items:[{feedbackId:'feedback-a',status:'uploading'}],nextCursor:'page-2'};
      if(op==='feedback.delete')return {feedbackId:input.feedbackId,status:'deleted'};
      throw Error('unexpected '+op);
    });
    mount({request,missingAudio:true});
    expect(screen.queryByRole('checkbox',{name:/段原始录音/})).toBeNull();
    fireEvent.click(screen.getByRole('button',{name:'查看我的反馈'}));
    await screen.findByText('feedback-a');
    fireEvent.click(screen.getByRole('button',{name:'加载更多反馈'}));
    await screen.findByText('feedback-b');
    expect(request).toHaveBeenCalledWith('feedback.list',{cursor:'page-2'});
    fireEvent.click(screen.getAllByRole('button',{name:'撤回这条反馈'})[0]);
    expect(request).not.toHaveBeenCalledWith('feedback.delete',expect.anything());
    fireEvent.click(screen.getByRole('button',{name:'确认撤回'}));
    await waitFor(()=>expect(screen.queryByText('feedback-a')).toBeNull());
    expect(request).toHaveBeenCalledWith('feedback.delete',{feedbackId:'feedback-a'});
  });
});
