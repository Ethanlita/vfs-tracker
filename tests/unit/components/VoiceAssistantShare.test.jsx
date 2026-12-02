import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import VoiceAssistantShare from '../../../src/components/VoiceAssistantShare.jsx';
import { submitAssistantFeedback } from '../../../src/utils/assistantFeedbackClient.js';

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
  it('previews the exact trace, preserves draft identity on retry and submits original clips only after both consents',async()=>{
    submitAssistantFeedback.mockRejectedValueOnce(new Error('请稍后重试')).mockResolvedValueOnce({feedbackId:'receipt-123'});
    const {request,context,clip}=mount();
    fireEvent.change(screen.getByRole('combobox',{name:/有多大帮助/}),{target:{value:'4'}});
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
    expect(second[1]).toMatchObject({sessionId:'session-123',rating:4,consent:{version:1,context:true,audio:true},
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
