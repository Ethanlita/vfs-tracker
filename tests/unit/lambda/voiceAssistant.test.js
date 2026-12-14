// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { VOICE_MATERIALS } from '../../../lambda-functions/gemini-proxy/assistantMaterials.mjs';
import { validateTurn } from '../../../lambda-functions/gemini-proxy/voiceAssistant.mjs';
import { prepareRecommendation, selectExercise } from '../../../lambda-functions/gemini-proxy/assistantRecommendation.mjs';
import { dispatchVoiceAssistant, dispatchVoiceAssistantAttachments } from '../../../lambda-functions/gemini-proxy/voiceAssistantService.mjs';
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
const documentFile = () => ({name:'user-selected-note.txt',mimeType:'text/plain',bytes:Buffer.from('private marker 98175')});

describe('single-turn chat attachments',()=>{
  it('sends the file to the selected provider and keeps it out of audit, quota and external knowledge search',async()=>{
    const d=services([batch(call('search_knowledge',{query:'private marker 98175'})),done]);
    const result=await dispatchVoiceAssistantAttachments({...request,message:''},'ownerA',null,[documentFile()],d);
    expect(result.status).toBe(200);
    const [provider]=d.model.mock.calls[0];
    expect(provider.provider).toBe('anthropic');
    expect(provider.attachments[0].bytes).toEqual(documentFile().bytes);
    expect(provider.system).toContain('本轮没有收到原始声音');
    expect(d.search).toHaveBeenCalledWith('private marker 98175',{});
    expect(d.config).toHaveBeenCalledTimes(1);
    expect(result.body.trace.calls).toEqual([{name:'search_knowledge'}]);
    expect(JSON.stringify([result.body,d.reserve.mock.calls,d.commit.mock.calls])).not.toMatch(/private marker|user-selected-note/);
    expect(d.reserve).toHaveBeenCalledTimes(1);
    expect(d.commit).toHaveBeenCalledTimes(1);
    expect(d.release).not.toHaveBeenCalled();
  });

  it('acknowledges native audio only on an explicitly selected compatible model',async()=>{
    // 合成的单声道 16 kHz 静音 WAV，未使用用户录音。
    const bytes=Buffer.from('UklGRkQAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YSAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==','base64');
    const files=[{name:'recording.wav',mimeType:'audio/wav',bytes}];
    const d=services();
    const rejected=await dispatchVoiceAssistantAttachments(request,'ownerA',null,files,d);
    expect(rejected.body.error).toBe('assistant_attachment_model');
    expect(d.config).not.toHaveBeenCalled();
    expect(d.reserve).not.toHaveBeenCalled();
    const result=await dispatchVoiceAssistantAttachments({...request,modelId:'gemini-4-hydrogen',expectedPoints:4},'ownerA',null,files,d);
    expect(result.status).toBe(200);
    const [input]=d.model.mock.calls[0];
    expect(input.provider).toBe('gemini');
    expect(input.system).toContain('本轮含原始录音');
    expect(input.attachments[0].bytes).toEqual(bytes);
    expect(d.reserve.mock.calls[0][0].cost).toBe(4);
    expect(d.commit).toHaveBeenCalledTimes(1);
  });

  it('never includes this turn’s file in historical summaries or a later text-only request',async()=>{
    const d=services();
    d.model.mockImplementation(input=>({
      measure:async()=>({tokens:input.history.length > 9 ? 205000 : 100}),
      next:async()=>input.compaction ? {calls:[],text:'历史概要',model:modelName} : done,
    }));
    const history=Array.from({length:16},(_,i)=>({role:i%2?'assistant':'user',content:'历史消息'+i}));
    const result=await dispatchVoiceAssistantAttachments({...request,history},'ownerA',null,[documentFile()],d);
    expect(result.status).toBe(200);
    expect(result.body.checkpoint.summary).toBe('历史概要');
    const invocations=d.model.mock.calls.map(([input])=>input);
    const compactions=invocations.filter(input=>input.compaction);
    expect(compactions).toHaveLength(1);
    expect(compactions[0]).not.toHaveProperty('attachments');
    expect(JSON.stringify(compactions)).not.toMatch(/private marker|user-selected-note/);
    expect(invocations.filter(input=>!input.compaction).every(input=>input.attachments.length===1)).toBe(true);
    expect((await dispatchVoiceAssistant(request,'ownerA',null,d)).status).toBe(200);
    expect(d.model.mock.calls.at(-1)[0]).not.toHaveProperty('attachments');
  });

  it('rejects route misuse, missing owners and invalid file bytes before reserving points',async()=>{
    const d=services(), files=[documentFile()];
    expect((await dispatchVoiceAssistantAttachments(request,null,null,files,d)).status).toBe(401);
    expect((await dispatchVoiceAssistantAttachments({mode:'assistant_action',op:'state.get',input:{}},'ownerA',null,files,d)).status).toBe(400);
    expect((await dispatchVoiceAssistantAttachments({...request,intent:'exercise_recommendation'},'ownerA',null,files,d)).status).toBe(400);
    expect((await dispatchVoiceAssistantAttachments(request,'ownerA',null,[],d)).status).toBe(400);
    expect((await dispatchVoiceAssistant({...request,attachments:files},'ownerA',null,d)).status).toBe(400);
    expect((await dispatchVoiceAssistant({...request,message:''},'ownerA',null,d)).status).toBe(400);
    const wrongType={...files[0],name:'sample.png',mimeType:'image/png'};
    expect((await dispatchVoiceAssistantAttachments(request,'ownerA',null,[wrongType],d)).status).toBeGreaterThanOrEqual(400);
    expect(d.reserve).not.toHaveBeenCalled();
    expect(d.store).not.toHaveBeenCalled();
    expect(d.model).not.toHaveBeenCalled();
  });

  it('releases a failed paid turn and keeps logs and errors free of provider input',async()=>{
    const d=services(), logger={warn:vi.fn()};
    d.model.mockImplementation(()=>({next:async()=>{throw Error('private marker 98175');}}));
    const result=await dispatchVoiceAssistantAttachments(request,'ownerA',logger,[documentFile()],d);
    expect(result.status).toBe(502);
    expect(JSON.stringify([result.body,logger.warn.mock.calls])).not.toMatch(/private marker|user-selected-note/);
    expect(d.release).toHaveBeenCalledTimes(1);
    expect(d.commit).not.toHaveBeenCalled();
  });
});
describe('saving a completed live practice card', () => {
  const metrics = { f0MedianHz:220, relativeLevelDb:-18, durationSeconds:2, coverage:0.8 };
  const row = { id:'take-1', itemId:'material-card-1', materialId:'wuxi', status:'analyzed',
    usable:true, algorithmVersion:'alg1', metrics };
  const input = { requestId:'original-card-event', type:'self_test', date:'2026-12-04',
    details:{ materialId:'wuxi', algorithmVersion:'alg1', effort:'easy', metrics, rounds:[row], notes:'only-in-private-event' } };
  const practiceRecord = { skill:'sentence_analysis', input };
  const recommend = { intent:'exercise_recommendation', observations:{
    materialId:'wuxi', algorithmVersion:'alg1', current:{ voicedCoverage:0.8, medianF0Hz:220 },
  } };
  const choose = { skill:'exercise_recommendation', cardId:'anchor-ab', evidenceId:'current', reason:'比较两遍', nextCheck:'回听目标音' };

  it.each([false, true])('persists the original card when the recommendation and save calls share a step (reversed=%s)', async reversed => {
    const actions = [call('complete_current_practice'), call('open_skill',choose)];
    const d = services([batch(...(reversed ? actions.reverse() : actions)), done]);
    d.store.mockResolvedValue({eventId:'real-receipt'});
    const result = await dispatchVoiceAssistant({...request,...recommend,practiceRecord},'ownerA',null,d);
    expect(result.status).toBe(200);
    expect(result.body.practiceRecord).toEqual({status:'saved',requestId:input.requestId,eventId:'real-receipt'});
    expect(result.body.actions.some(action=>action.cardId==='anchor-ab')).toBe(true);
    expect(d.store.mock.calls.filter(([, op])=>op==='events.record')).toEqual([['ownerA','events.record',input]]);
    expect(JSON.stringify(d.model.mock.calls)).not.toMatch(/original-card-event|only-in-private-event/);
  });

  it('reports an unconfirmed write, even when the model claims success or calls twice', async () => {
    const d = services([batch(call('complete_current_practice'),call('complete_current_practice')), {...done,text:'已成功保存。'}]);
    d.store.mockRejectedValue(new Error('storage unavailable'));
    const result = await dispatchVoiceAssistant({...request,practiceRecord},'ownerA',null,d);
    expect(result.body.practiceRecord).toEqual({status:'retry',requestId:input.requestId});
    expect(result.body.reply).toContain('尚未确认保存');
    expect(d.store.mock.calls.filter(([, op])=>op==='events.record')).toHaveLength(1);
  });

  it('does not write without a decision or with model-supplied measurements', async () => {
    for (const steps of [[batch(call('complete_current_practice',{hz:999})),done],[done]]) {
      const d = services(steps);
      const result = await dispatchVoiceAssistant({...request,practiceRecord},'ownerA',null,d);
      expect(result.status).toBe(200);
      expect(result.body.practiceRecord).toBeUndefined();
      expect(d.store.mock.calls.filter(([, op])=>op==='events.record')).toHaveLength(0);
    }
  });

  it('rejects incomplete practice material and mixed cards before reserving points', async () => {
    const asPractice = (exerciseId, materialId, rounds, steps) => ({skill:'interactive_practice',
      input:{...input,type:'self_practice',details:{...input.details,practiceContent:'轻松起音',exerciseId,materialId,rounds}},...(steps?{steps}:{})});
    const onset = {...row,materialId:'a'};
    const other = {...onset,id:'take-2'};
    const steps = [{id:onset.id,step:0},{id:other.id,step:1}];
    for (const invalid of [
      {...practiceRecord,skill:'interactive_test'},
      {...practiceRecord,input:{...input,details:{...input.details,rounds:[row,{...row,id:'take-2',itemId:'other-card'}]}}},
      {...practiceRecord,input:{...input,details:{...input.details,audio:'invalid-field'}}},
      asPractice('closure','a',[onset],steps.slice(0,1)),
      asPractice('closure','a',[onset,other],[steps[0],{id:onset.id,step:1}]),
      asPractice('closure','wuxi',[row,{...row,id:'take-2'}],steps),
    ]) {
      const d = services();
      const result = await dispatchVoiceAssistant({...request,practiceRecord:invalid},'ownerA',null,d);
      expect(result.status).toBe(400);
      expect(d.reserve).not.toHaveBeenCalled();
      expect(d.store).not.toHaveBeenCalled();
    }
    const d = services([batch(call('complete_current_practice')),done]);
    d.store.mockResolvedValue({eventId:'complete-onset'});
    const result = await dispatchVoiceAssistant({...request,practiceRecord:asPractice('closure','a',[onset,other],steps)},'ownerA',null,d);
    expect(result.status).toBe(200);
    expect(result.body.practiceRecord?.eventId).toBe('complete-onset');
  });
});

describe('self-reported breathing practice',()=>{
  const record={skill:'interactive_practice',breathing:{itemId:'breath-one',completedSteps:3},
    input:{type:'self_practice',requestId:'breath-one',date:'2026-12-01',
      details:{exerciseId:'breathing',practiceContent:'舒适呼吸',effort:'easy',rounds:[]},
      link:{sessionId:'session-b',itemId:'breath-one'}}};
  it('writes only after a tool call and returns the event receipt',async()=>{
    const deps=services([batch(call('complete_current_practice')),done]);
    deps.store.mockResolvedValue({eventId:'breath-result'});
    const result=await dispatchVoiceAssistant({...request,practiceRecord:record},'ownerA',null,deps);
    expect(result.body.practiceRecord).toEqual({status:'saved',requestId:'breath-one',eventId:'breath-result'});
    expect(deps.store).toHaveBeenCalledWith('ownerA','events.record',record.input);
    expect(deps.model.mock.calls[0][0].system).toContain('"selfReportedSteps":3');
  });
  it.each([
    {...record,breathing:{...record.breathing,completedSteps:2}},
    {...record,breathing:{...record.breathing,itemId:'other'}},
    {...record,input:{...record.input,details:{...record.input.details,effort:'pain'}}},
    {...record,input:{...record.input,details:{...record.input.details,metrics:{f0MedianHz:200}}}},
  ])('rejects incomplete, mismatched or measured breathing submissions',async candidate=>{
    const deps=services();
    const result=await dispatchVoiceAssistant({...request,practiceRecord:candidate},'ownerA',null,deps);
    expect(result.status).toBe(400);
    expect(deps.store).not.toHaveBeenCalled();
  });
});

describe('authenticated assistant',()=>{
  it('sends first-take evidence and alignment limits to the provider and omits unset ratings',async()=>{
    const d=services([done]);
    const current={detectedMedianF0Hz:212, voicedSec:.79, voicedCoverage:.54, rmsDbfs:-21.5,
      durationSec:3, longestVoicedSec:.32, alignmentStatus:'unavailable',expectedBoundaries:9,candidateBoundaries:7};
    const observations={materialId:'wuxi',algorithmVersion:'test',effort:'unknown',preference:'unsure',
      current:{...current,pcm:[1],voicedRegions:[[0,.3]]}};
    const result=await dispatchVoiceAssistant({...request,message:'我读了「他去无锡市，我到黑龙江」。',observations},'ownerA',null,d);
    expect(result.status).toBe(200);
    const prompt=d.model.mock.calls[0][0];
    expect(prompt.message).toContain(JSON.stringify(result.body.trace.context.observations));
    expect(result.body.trace.context.observations).toEqual({materialId:'wuxi',algorithmVersion:'test',current});
    expect(prompt.message).not.toMatch(/unknown|unsure|voicedRegions|pcm|previous/);
    expect(prompt.system).toContain('一遍可用录音就能完成点评');
    expect(prompt.system).toContain('需要而缺少对照才请补录');
    expect(prompt.system).toContain('普通首遍点评直接给一个现在能试的小练习');
    expect(prompt.system).toContain('一个最值得改善的地方');
    expect(prompt.system).toContain('playbackOnly=true');
    expect(prompt.system).not.toContain('用户主动要练法或选卡时才给练习动作');
    expect(prompt.tools.some(t=>t.name==='complete_current_practice')).toBe(false);
  });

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
  it('reports each running tool before it executes and closes the progress lease on success or failure',async()=>{
    const d=services([batch(call('query_events',{limit:1}),call('search_knowledge',{query:'呼吸'})),done]);
    const record=vi.fn(),close=vi.fn();
    d.progress={open:vi.fn(async()=>({record,close}))};
    const body={...request,progressId:'attempt-1'};
    const result=await dispatchVoiceAssistant(body,'ownerA',null,d);
    expect(result.status).toBe(200);
    expect(d.progress.open).toHaveBeenCalledWith('ownerA',request.requestId,'attempt-1');
    expect(record.mock.calls.flat()).toEqual(['analyze','query_events','search_knowledge','analyze']);
    expect(record.mock.invocationCallOrder[1]).toBeLessThan(d.store.mock.invocationCallOrder[0]);
    expect(record.mock.invocationCallOrder[2]).toBeLessThan(d.search.mock.invocationCallOrder[0]);
    expect(close).toHaveBeenCalledTimes(1);
    d.config.mockRejectedValueOnce(Error('unavailable'));
    expect((await dispatchVoiceAssistant(body,'ownerA',null,d)).status).toBe(502);
    expect(close).toHaveBeenCalledTimes(2);
    expect(d.commit).toHaveBeenCalledTimes(1);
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
  describe('evidence-led exercise recommendation',()=>{
    const intent='exercise_recommendation';
    const observations={materialId:'map',algorithmVersion:'v2',effort:'easy',preference:'current',
      current:{medianF0Hz:190,p10F0Hz:150,p90F0Hz:225,voicedCoverage:0.84,rmsDbfs:-18},
      previous:{medianF0Hz:185,p10F0Hz:155,p90F0Hz:220,voicedCoverage:0.82,rmsDbfs:-17}};
    const choose={skill:intent,cardId:'anchor-ab',evidenceId:'current',reason:'先了解自己对两遍读音的偏好。',nextCheck:'回放「递」，听听更喜欢哪一遍。'};
    const recommend=(d,fields={})=>dispatchVoiceAssistant({...request,intent,...fields},'ownerA',null,d);
    it('delivers one selected card using actual current measurements, without looking up history',async()=>{
      const d=services([batch(call('open_skill',choose))]);
      const r=await recommend(d,{observations});
      expect(r.status).toBe(200);
      expect(r.body.actions).toEqual([{type:'skill',skill:'interactive_practice',cardId:'anchor-ab',label:'同一句，选自己喜欢的听感'}]);
      expect(r.body.reply).toContain('190 Hz');expect(r.body.reply).toContain(choose.reason);expect(r.body.reply).toContain(choose.nextCheck);
      expect(r.body.reply).toContain('我把地图递给你');expect(r.body.reply).toContain('150–225 Hz（约 7 个半音）');
      expect(r.body.trace.calls[0].result.evidence[0]).toMatchObject({id:'current',spanSemitones:7,effort:'easy',rmsDbfs:-18,
        previous:{p10F0Hz:155,p90F0Hz:220,rmsDbfs:-17}});
      expect(d.model.mock.calls[0][0].message).toContain('"id":"current"');
      expect(d.store).not.toHaveBeenCalled();expect(d.commit).toHaveBeenCalledOnce();
    });
    it('uses a partial detected-frame median to choose a card without claiming a word or two-take comparison',async()=>{
      const d=services([batch(call('open_skill',choose))]);
      const sample={...observations,materialId:'wuxi',current:{voicedCoverage:0.45,detectedMedianF0Hz:270,voicedSec:0.4,rmsDbfs:-23.8,
        longestVoicedSec:0.22,alignmentStatus:'unavailable',expectedBoundaries:9,candidateBoundaries:7}};
      const r=await recommend(d,{observations:sample});
      expect(r.status).toBe(200);
      expect(r.body.reply).toContain('已检出帧的基频中位数约 270 Hz');
      expect(r.body.reply).toContain('45%');
      const [evidence]=r.body.trace.calls[0].result.evidence;
      expect(evidence.limits).toContain('只覆盖部分发声');
      expect(evidence).toMatchObject({materialText:'他去无锡市，我到黑龙江',longestVoicedSec:0.22,
        alignmentStatus:'unavailable',expectedBoundaries:9,candidateBoundaries:7});
      expect(evidence.previous).toBeUndefined();
      expect(evidence.spanSemitones).toBeUndefined();
      expect(r.body.actions[0]).toMatchObject({skill:'interactive_practice',cardId:'anchor-ab'});
      expect(d.store).not.toHaveBeenCalled();
      expect(d.commit).toHaveBeenCalledOnce();
    });
    it.each([
      {voicedCoverage:0.279,detectedMedianF0Hz:270,voicedSec:0.4},
      {voicedCoverage:0.45,detectedMedianF0Hz:270,voicedSec:0.069},
      {voicedCoverage:0.45,detectedMedianF0Hz:270},
      {voicedCoverage:0.45,voicedSec:0.4},
    ])('requests another sample without charging when partial-frame evidence is incomplete: %j',async current=>{
      const d=services();
      const r=await recommend(d,{observations:{...observations,current}});
      expect(r.body.actions[0]).toMatchObject({skill:'sentence_analysis',forRecommendation:true});
      if(current.voicedCoverage<0.28)expect(r.body.reply).toContain('27.9%');
      expect(d.model).not.toHaveBeenCalled();
      expect(d.reserve).not.toHaveBeenCalled();
    });
    it('uses only recent authorized measurement fields and ignores notes-only records',async()=>{
      const d=services([batch(call('open_skill',{...choose,evidenceId:'recent-1'}))]);
      d.store.mockResolvedValue({events:[
        {eventId:'note',type:'self_practice',date:'2026-12-02',details:{notes:'private-note'}},
        {eventId:'test',type:'self_test',date:'2026-12-01',details:{materialId:'map',algorithmVersion:'v2',
          metrics:{f0MedianHz:172,f0P10Hz:150,f0P90Hz:200,coverage:0.81,relativeLevelDb:-24},notes:'private-note'}}]});
      const r=await recommend(d);
      expect(r.status).toBe(200);expect(r.body.reply).toContain('2026-12-01');expect(r.body.reply).toContain('172 Hz');
      expect(r.body.reply).toContain('150–200 Hz');expect(r.body.reply).toContain('整体覆盖');
      expect(r.body.trace.calls[0].result.evidence[0]).toMatchObject({p10F0Hz:150,p90F0Hz:200,rmsDbfs:-24});
      expect(d.store).toHaveBeenCalledWith('ownerA','events.query',expect.objectContaining({limit:50,timeZone:'Asia/Tokyo'}));
      expect(d.model.mock.calls[0][0].message).not.toContain('private-note');
    });
    it('offers free sampling for missing measurements; unusable current audio never falls back to older records',async()=>{
      for(const sample of [undefined,{...observations,current:{voicedCoverage:0.3,medianF0Hz:160}}]){
        const d=services();
        const r=await recommend(d,{observations:sample});
        expect(r.status).toBe(200);expect(r.body.model).toBe('练习引导');
        expect(r.body.actions).toEqual([expect.objectContaining({skill:'sentence_analysis',forRecommendation:true})]);
        expect(d.store).toHaveBeenCalledTimes(sample?0:1);
        expect(d.reserve).not.toHaveBeenCalled();expect(d.model).not.toHaveBeenCalled();
      }
    });
    it('pauses for pain or high effort, even when an old good sample exists',async()=>{
      const d=services();
      const today=new Date().toISOString().slice(0,10);
      d.store.mockResolvedValue({events:[{date:today,details:{notes:'同日记录'}},{date:today,details:{effort:'high'}},
        {date:'2026-11-14',details:{metrics:{f0MedianHz:100,coverage:1}}}]});
      for(const sample of [undefined,{...observations,effort:'pain'}]){
        const r=await recommend(d,{observations:sample,timeZone:'UTC'});
        expect(r.body.actions).toEqual([]);expect(r.body.reply).toContain('先暂停');
      }
      expect(d.reserve).not.toHaveBeenCalled();expect(d.model).not.toHaveBeenCalled();
    });
    it('offers a fresh comfortable-day sample after previous discomfort, without using older good audio',async()=>{
      const d=services();
      const yesterday=new Date(Date.now()-86400000).toISOString().slice(0,10);
      d.store.mockResolvedValue({events:[{date:yesterday,details:{effort:'pain'}},
        {date:'2026-11-14',details:{metrics:{f0MedianHz:172,coverage:0.81},materialId:'map',algorithmVersion:'v2'}}]});
      const r=await recommend(d,{timeZone:'UTC'});
      expect(r.body.actions).toEqual([expect.objectContaining({skill:'sentence_analysis',forRecommendation:true})]);
      expect(r.body.reply).toContain(yesterday);expect(r.body.reply).toContain('如果仍然不舒服');expect(r.body.reply).not.toContain('172');
      expect(d.reserve).not.toHaveBeenCalled();expect(d.model).not.toHaveBeenCalled();
    });
    it('labels the limits of a manually entered hospital value without synthesizing a pitch range',async()=>{
      const d=services([batch(call('open_skill',{...choose,evidenceId:'recent-1'}))]);
      d.store.mockResolvedValue({events:[{date:'2026-12-01',type:'hospital_test',details:{fundamentalFrequency:180,location:'private-hospital'}}]});
      const r=await recommend(d);
      expect(r.body.reply).toContain('医院测试');expect(r.body.reply).toContain('用户录入');expect(r.body.reply).not.toContain('P10');
      expect(d.model.mock.calls[0][0].message).not.toContain('private-hospital');
    });
    it('rejects inverted or incomplete client percentiles before charging',async()=>{
      for(const fields of [{p10F0Hz:200},{p90F0Hz:180},{p90F0Hz:null}]){
        const d=services();
        const r=await recommend(d,{observations:{...observations,current:{...observations.current,...fields}}});
        expect(r.body.error).toBe('invalid_observations');expect(d.reserve).not.toHaveBeenCalled();
      }
    });
    it('rejects empty or malformed tool output without accepting a card',async()=>{
      for(const step of [done,undefined,{calls:[null],text:'',model:modelName}]){
        const d=services([step]);
        const r=await recommend(d,{observations});
        expect(r.status).toBe(502);expect(r.body.error).toBe('recommendation_incomplete');
        expect(d.commit).not.toHaveBeenCalled();expect(d.release).toHaveBeenCalledOnce();
      }
    });
    it('reports history lookup failure and rejects unknown intents without charging',async()=>{
      const d=services();d.store.mockRejectedValue(Error('database unavailable'));
      expect((await recommend(d)).body.error).toBe('recommendation_history_unavailable');
      expect((await recommend(d,{intent:'arbitrary'})).status).toBe(400);
      expect(d.reserve).not.toHaveBeenCalled();expect(d.model).not.toHaveBeenCalled();
    });
    it('does not accept invented evidence, off-catalogue exercises, missing reasoning or text-only choices',async()=>{
      for(const fields of [{evidenceId:'invented'},{cardId:'invented'},{nextCheck:''},{reason:''}]){
        const d=services([batch(call('open_skill',{...choose,...fields})),done]);
        const r=await recommend(d,{observations});
        expect(r.body.error).toBe('recommendation_incomplete');
        expect(d.commit).not.toHaveBeenCalled();expect(d.release).toHaveBeenCalledOnce();
      }
    });
    it('resolves a recommendation raised by the conversational agent with one charge and no catalogue',async()=>{
      const d=services([batch(call('open_skill',{skill:intent})),batch(call('open_skill',choose))]);
      const r=await dispatchVoiceAssistant({...request,message:'我这次适合练什么？',observations},'ownerA',null,d);
      expect(r.body.actions[0]).toMatchObject({skill:'interactive_practice',cardId:'anchor-ab'});
      expect(d.commit).toHaveBeenCalledOnce();
      const empty=services([batch(call('open_skill',{skill:intent}))]);
      const other=await dispatchVoiceAssistant({...request,message:'我这次适合练什么？'},'ownerA',null,empty);
      expect(other.body.actions[0]).toMatchObject({skill:'sentence_analysis',forRecommendation:true});
    });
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

describe('首遍声学数据的服务端边界', () => {
  const words=VOICE_MATERIALS.find(m=>m.id==='map').syllables.map((w,i)=>({...w,startSec:i/4,endSec:i/4+.18,
    rmsDbfs:-22+i, f2Hz:1550+i*5, highLowBandDb:-14, periodicity:.95, f0ContourHz:[null,186,189,191,null]}));
  const observations={materialId:'map',algorithmVersion:'mandarin-local-1.4.0',focus:'timbre',
    current:{alignmentStatus:'manual',durationSec:2,syllables:words}};
  const timed={alignmentStatus:'unavailable',durationSec:2,voicedCoverage:0,rmsDbfs:-22,replaySegments:[
    {startSec:.2,endSec:.5,rmsDbfs:-21},{startSec:.8,endSec:1.2,rmsDbfs:-18}]};
  it('供应商实际收到方向与可回听的每个字，拼音取自语料，额外字段不进入请求',async()=>{
    const d=services([done]);
    const dirty=structuredClone(observations);
    Object.assign(dirty.current.syllables[0],{pinyin:'forged',raw:[1,2],note:'INVALID FIELD'});
    const result=await dispatchVoiceAssistant({...request,observations:dirty},'ownerA',null,d);
    expect(result.status).toBe(200);
    expect(result.body.trace.context.observations).toEqual(observations);
    const {message,system}=d.model.mock.calls[0][0];
    expect(message).toContain(JSON.stringify(result.body.trace.context.observations));
    expect(message).not.toMatch(/forged|INVALID FIELD|"raw"/);
    expect(system).toContain('replaySegments');
  });
  it('点评只收到可定位的字和原文索引，连读组及其读数不进入上下文', async () => {
    const singles = [0,3,6].map(i => ({...words[i],wordIndex:i}));
    const current = {durationSec:2,alignmentStatus:'partial',syllables:singles,wordGroups:[{text:'任意文字',medianF0Hz:123}]};
    const d = services([done]);
    const response = await dispatchVoiceAssistant({...request,observations:{...observations,current}},'ownerA',null,d);
    expect(response.status).toBe(200);
    const known = response.body.trace.context.observations.current;
    expect(known.syllables).toEqual(singles);
    expect(known.wordGroups).toBeUndefined();
    expect(d.model.mock.calls[0][0].message).toContain(JSON.stringify(known));
  });
  it.each([[0,0],[3,2],[0,7],[0,1.5],[1,3]])('拒绝重复、越界、倒序或与原文不符的稀疏索引 %j %j', (i,j) => {
    const current = {durationSec:2,alignmentStatus:'partial',syllables:[{...words[0],wordIndex:i},{...words[3],wordIndex:j}]};
    expect(() => validateTurn({...request,observations:{...observations,current}})).toThrow('invalid_observations');
  });
  it('从局部测量判定回听用途，客户端不能将一个噪声段标为声音依据',async()=>{
    const current={...timed,replaySegments:[{...timed.replaySegments[0],playbackOnly:false},
      {...timed.replaySegments[1],periodicity:.97,medianF0Hz:208,playbackOnly:true}]};
    const d=services([done]);
    const result=await dispatchVoiceAssistant({...request,observations:{...observations,current}},'ownerA',null,d);
    const segments=result.body.trace.context.observations.current.replaySegments;
    expect(segments[0].playbackOnly).toBe(true);
    expect(segments[1].playbackOnly).toBeUndefined();
    expect(d.model.mock.calls[0][0].message).toContain(JSON.stringify(segments));
  });
  it('无全句基频也能按区段选卡并保留上遍的局部测量',async()=>{
    const onlyActivity=validateTurn({...request,observations:{...observations,focus:'rhythm',current:timed}});
    expect(await prepareRecommendation(onlyActivity,()=>{throw Error('不应读取历史');})).toMatchObject({status:'sample'});
    const segments=timed.replaySegments.map(p=>({...p,medianF0Hz:201}));
    const turn=validateTurn({...request,observations:{...observations,focus:'rhythm',current:{...timed,replaySegments:segments},previous:observations.current}});
    const result=await prepareRecommendation(turn,()=>{throw Error('应当只使用本次录音');});
    expect(result.status).toBe('choose');
    expect(result.evidence[0]).toMatchObject({directions:['rhythm','pitch'],focus:'rhythm',previous:{syllables:words}});
    expect(result.evidence[0].hz).toBeUndefined();
    const selection=selectExercise({evidenceId:'current',cardId:'anchor-ab',reason:'已有两个活动区段。',nextCheck:'回听间隔。'},result);
    expect(selection.reply).toContain('2 个活动区段');
    expect(selection.reply).not.toMatch(/Hz|NaN/);
  });
  it.each([
    ['倒序',o=>{o.current.syllables.reverse();}],
    ['覆盖重叠',o=>{o.current.syllables[1].startSec=0;}],
    ['超出录音',o=>{o.current.syllables.at(-1).endSec=3;}],
    ['字与语料不符',o=>{o.current.syllables[2].char='条';}],
    ['曲线长度错误',o=>{o.current.syllables[1].f0ContourHz=[193];}],
    ['同时缺测与有基频',o=>{o.current.syllables[1].pitchMissing='clipped';}],
    ['未知方向',o=>{o.focus=['pitch'];}],
    ['区段假配字',o=>{o.current.alignmentStatus='unavailable';}],
    ['字和无标签区段混用',o=>{o.current.replaySegments=timed.replaySegments;}],
    ['区段过多',o=>{o.current={...timed,replaySegments:Array(13).fill(timed.replaySegments[0])};}],
  ])('拒绝%s',(_,change)=>{
    const invalid=structuredClone(observations);change(invalid);
    expect(()=>validateTurn({...request,observations:invalid})).toThrow('invalid_observations');
  });
});
