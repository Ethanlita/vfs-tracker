// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { dispatchVoiceAssistant } from '../../../lambda-functions/gemini-proxy/voiceAssistantService.mjs';
import { createModelConversation } from '../../../lambda-functions/gemini-proxy/voiceAssistantModels.mjs';

const request = {mode:'voice_assistant',requestId:'unit-a',modelId:'claude-haiku',expectedPoints:1,message:'继续今天的练习',timeZone:'Asia/Tokyo'};
const modelName = 'claude-haiku-5-5';
function services(steps = [{text:'完成练习后请核对草稿。',calls:[],model:modelName}]) {
  const state={revision:3,plans:[],session:null};
  return {makeId:vi.fn(()=> 'draft1'), store:vi.fn(async(_user,op)=>op==='events.query'?{total:1,events:[{type:'self_practice',date:'2026-11-29',eventId:'p1',details:{practiceContent:'衣'}}]}:state),
    vault:vi.fn(),search:vi.fn(async()=>({retrieval:'local_keyword',sources:[{id:'d1',title:'使用指南',url:'/docs?doc=a.md',revision:'v',text:'打开音阶练习。'}]})),
    settings:vi.fn(async()=>({dailyPoints:24,disabledModels:[],modelMultipliers:{}})),config:vi.fn(async()=>({model:modelName,apiKey:'private-test-key'})),
    reserve:vi.fn(async()=>({ok:true,reservationToken:'secret-token'})),commit:vi.fn(async()=>({ok:true,used:1,remaining:23,limit:24,nextResetAt:null})),
    release:vi.fn(),model:vi.fn(()=>({next:vi.fn(async()=>steps.shift())}))};
}
const call = (name,args={},id=name)=>({id,name,args});
const batch = (...calls)=>({calls,model:modelName,text:''});
const done = {calls:[],text:'建议先试一句。',model:modelName};
describe('authenticated assistant',()=>{
  it('forwards only the authorized owner and exposes tool results as reviewable evidence',async()=>{
    const d=services([batch(call('query_events',{limit:5}),call('search_knowledge',{query:'音阶'})),batch(call('open_skill',{skill:'today_practice'})),done]);
    const r=await dispatchVoiceAssistant(request,'ownerA',null,d);
    expect(r.status).toBe(200);
    expect(d.store).toHaveBeenCalledWith('ownerA','events.query',{limit:5,timeZone:'Asia/Tokyo'});
    expect(r.body.actions[0]).toMatchObject({type:'skill',skill:'today_practice'});
    expect(r.body.trace.calls[0].result.events[0].eventId).toBe('p1');
    expect(r.body.trace.sources[0]).toMatchObject({id:'d1',revision:'v',excerpt:'打开音阶练习。'});
    expect(r.body.trace.toolSchemaVersion).toMatch(/^[a-f0-9]{64}$/);
    expect(r.body.trace.context.message).toBe(request.message);
    expect(JSON.stringify(r.body)).not.toMatch(/secret-token|private-test-key/);
    expect(d.commit).toHaveBeenCalledTimes(1);expect(d.release).not.toHaveBeenCalled();
  });
  it('rebuilds twice when two tool rounds exceed the context window, preserving both receipts and one charge', async () => {
    const model = 'gpt-6.2-sol';
    const history = Array.from({length:24}, (_, i) => ({role:i % 2 ? 'assistant' : 'user', content:'练'.repeat(3000)}));
    const d = services();
    d.config.mockResolvedValue({model,apiKey:'fixture'});
    const toolNames = ['get_practice_state','query_events'];
    const rejectedCounts = [];
    const finalPrompts = [];
    let summaries = 0;
    const fetchImpl = async (url, {body}) => {
      const payload = JSON.parse(body);
      const messages = payload.input.filter(row => row.role);
      const prompt = messages.at(-1).content;
      const restored = toolNames.filter(name => prompt.includes('"name":"' + name + '"')).length;
      if (url.endsWith('/input_tokens')) {
        const hasNewToolResult = payload.input.some(row => row.type === 'function_call_output');
        const tokens = (messages.length - 1) * 7000 + restored * 12100 + (hasNewToolResult ? 30000 : 0);
        if (hasNewToolResult) rejectedCounts.push(tokens);
        return {ok:true,json:async () => ({input_tokens:tokens})};
      }
      let output;
      if (!payload.tools.length) {
        summaries++;
        output = [{type:'message',role:'assistant',content:[{type:'output_text',text:'保留此前练习目标。'}]}];
      } else if (restored < toolNames.length) {
        output = [{type:'function_call',call_id:'call-' + restored,name:toolNames[restored],arguments:'{}'}];
      } else {
        finalPrompts.push(prompt);
        output = [{type:'message',role:'assistant',content:[{type:'output_text',text:'找到计划与练习记录。'}]}];
      }
      return {ok:true,json:async () => ({model,status:'completed',output})};
    };
    d.model.mockImplementation(args => createModelConversation({...args,fetchImpl}));
    const result = await dispatchVoiceAssistant({...request,modelId:model,expectedPoints:4,history}, 'ownerA', null, d);
    expect(result.status).toBe(200);
    expect(rejectedCounts).toEqual([198000,210100]);
    expect(summaries).toBe(1);
    expect(result.body.checkpoint.coveredMessages).toBe(12);
    expect(finalPrompts).toHaveLength(1);
    expect(finalPrompts[0]).toContain('"revision":3');
    expect(finalPrompts[0]).toContain('"eventId":"p1"');
    expect(d.store.mock.calls.map(([,op]) => op)).toEqual(['state.get','events.query']);
    expect(d.commit).toHaveBeenCalledOnce();
  });
  it('produces a private event draft but does not write or call any feedback vault from a tool',async()=>{
    const d=services([batch(call('draft_event',{type:'hospital_test',location:'医院',date:'2026-12-01',fundamentalFrequency:195}),
      call('feedback.submit',{consent:true})),done]);
    const r=await dispatchVoiceAssistant(request,'ownerA',null,d);
    expect(r.body.actions[0].input).toEqual({requestId:'draft1',type:'hospital_test',date:'2026-12-01',details:{location:'医院',fundamentalFrequency:195}});
    expect(r.body.trace.calls[1].result.error).toBe('unknown_tool');
    expect(d.store).not.toHaveBeenCalled();expect(d.vault).not.toHaveBeenCalled();
  });
  it('rejects invalid owner, unauthorized data, and a stale quote before a model request',async()=>{
    const d=services();
    for(const [body,owner,status] of [[request,'',401],[{...request,owner:'another'},'A',400],
      [{...request,observations:{materialId:'di',algorithmVersion:'v1',current:{voicedCoverage:2}}},'A',400],
      [{...request,expectedPoints:5},'A',409]]) {
      expect((await dispatchVoiceAssistant(body,owner,null,d)).status).toBe(status);
    }
    expect(d.reserve).not.toHaveBeenCalled();expect(d.model).not.toHaveBeenCalled();
  });
  it('fails closed and releases a successful reservation on provider failure',async()=>{
    const d=services();d.model.mockImplementation(()=>{throw Error('break')});
    const r=await dispatchVoiceAssistant(request,'A',null,d);expect(r.status).toBe(502);
    expect(d.release).toHaveBeenCalledTimes(1);expect(d.commit).not.toHaveBeenCalled();
  });
  it('routes explicit state and feedback actions without charging or returning a nested data object',async()=>{
    const d=services();d.vault.mockResolvedValue({feedbackId:'f1'});
    expect((await dispatchVoiceAssistant({mode:'assistant_action',op:'state.get',input:{}},'A',null,d)).body).toMatchObject({success:true,revision:3});
    expect((await dispatchVoiceAssistant({mode:'assistant_action',op:'feedback.list',input:{}},'A',null,d)).body.feedbackId).toBe('f1');
    expect(d.vault).toHaveBeenCalledWith('A','feedback.list',{});expect(d.reserve).not.toHaveBeenCalled();
  });
});
describe('native provider tool APIs',()=>{
  const fixtures={
    anthropic:{model:modelName,role:'assistant',stop_reason:'tool_use',content:[{type:'tool_use',id:'id1',name:'get_practice_state',input:{}}]},
    openai:{model:'gpt-6-luna',status:'completed',output:[{type:'function_call',call_id:'id1',name:'get_practice_state',arguments:'{}'}]},
    gemini:{modelVersion:'gemini-4-hydrogen',candidates:[{finishReason:'STOP',content:{role:'model',parts:[{thoughtSignature:'signature',functionCall:{name:'get_practice_state',args:{}}}]}}]},
  };
  for(const [provider,fixture] of Object.entries(fixtures)){
    it(provider+' replays structured calls, protects the receipt and passes tool output on the next step',async()=>{
      const model=fixture.model||fixture.modelVersion;
      const requests=[], fetchImpl=vi.fn(async(url,init)=>{requests.push(JSON.parse(init.body));return {ok:true,json:async()=>fixture}});
      const conversation=createModelConversation({provider,model,apiKey:'k',system:'sys',message:'begin',tools:[],history:[],fetchImpl});
      const step=await conversation.next();
      expect(step.calls[0]).toMatchObject({name:'get_practice_state',args:{}});
      await conversation.next([{...step.calls[0],value:{revision:3}}]);
      expect(JSON.stringify(requests[1])).toContain('revision');
      if(provider==='gemini')expect(JSON.stringify(requests[1])).toContain('thoughtSignature');
      if(provider==='openai')expect(requests[1].store).toBe(false);
      const wrong=createModelConversation({provider,model:'unrelated',apiKey:'k',system:'sys',message:'begin',history:[],tools:[],fetchImpl});
      await expect(wrong.next()).rejects.toMatchObject({code:'provider_model_mismatch'});
    });
  }
});
