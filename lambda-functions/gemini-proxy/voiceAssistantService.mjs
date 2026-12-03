/** Authenticated chat/action dispatcher. Extract owner from the gateway once, never accept an owner from the body. */
import { randomUUID } from 'node:crypto';
import { resolvePracticeModel } from './practiceModels.mjs';
import { providerConfig } from './practiceCoachService.mjs';
import { readPracticeCoachSettings } from './practiceCoachSettings.mjs';
import { reservePracticeCoachPoints, commitPracticeCoachPoints, releasePracticeCoachPoints } from './practiceCoachQuota.mjs';
import { prepareRecommendation, guidanceFor } from './assistantRecommendation.mjs';
import { validateTurn, runVoiceTurn } from './voiceAssistant.mjs';
import { createModelConversation } from './voiceAssistantModels.mjs';
import { searchKnowledge } from './voiceAssistantKnowledge.mjs';
import { runAssistantStore } from './assistantStore.mjs';
import { assistantProgress, validProgressIds } from './assistantProgress.mjs';
import { runAssistantFeedback } from './assistantFeedback.mjs';

const operations=new Set(['state.get','events.query','events.record','plan.create','plan.update','plan.delete','session.save','session.clear',
  'feedback.begin','feedback.chunk','feedback.submit','feedback.list','feedback.get','feedback.readChunk','feedback.delete']);
const fail=(status,error)=>({status,body:{success:false,error}});
const defaults={settings:readPracticeCoachSettings,config:providerConfig,makeId:randomUUID,model:createModelConversation,
  progress:assistantProgress,store:runAssistantStore,vault:runAssistantFeedback,search:searchKnowledge,reserve:reservePracticeCoachPoints,
  commit:commitPracticeCoachPoints,release:releasePracticeCoachPoints};
export async function dispatchVoiceAssistant(body,owner,logger,deps=defaults) {
  if(!owner || typeof owner!=='string')return fail(401,'authentication_required');
  let hold,options,newCheckpoint,progress;
  const receipt=()=>({userId:owner,requestId:body.requestId,reservationToken:hold.reservationToken});
  try{
    if(body?.mode==='assistant_action'){
      if(body.op==='turn.progress'){
        const {requestId,progressId}=body.input || {};
        if(!validProgressIds(requestId,progressId))return fail(400,'invalid_assistant_request');
        const stages=await deps.progress.read(owner,requestId,progressId);
        return {status:200,body:{success:true,stages}};
      }
      if(!operations.has(body.op) || !body.input || typeof body.input!=='object' || Array.isArray(body.input))return fail(400,'invalid_assistant_action');
      const run=body.op.startsWith('feedback.')?deps.vault:deps.store;
      const data=await run(owner,body.op,body.input);
      return {status:200,body:{...data,success:true}};
    }
    if(body?.mode!=='voice_assistant')return fail(400,'invalid_assistant_request');
    const turn=validateTurn(body);
    const read=(op,input)=>deps.store(owner,op,input);
    if(body.progressId && deps.progress) {
      try {progress=await deps.progress.open(owner,body.requestId,body.progressId);} catch { /* 遥测不可用时照常回答。 */ }
    }
    if(turn.intent==='exercise_recommendation') await progress?.record(turn.observations?'recommendation':'query_events');
    // 无需调用模型的采样与暂停提示，直接返回；整个推荐共用同一个账号隔离的查询入口。
    const recommendation=turn.intent==='exercise_recommendation' ? await prepareRecommendation(turn,read) : null;
    const guidance=recommendation && guidanceFor(recommendation);
    if(guidance) return {status:200,body:{success:true,...guidance,model:'练习引导',provider:null,modelId:null,
      toolActivity:[],citations:[],trace:{version:1,context:{intent:turn.intent},calls:[{name:'recommendation_evidence',arguments:{},result:recommendation}],sources:[]}}};
    const settings=await deps.settings();
    const selected=resolvePracticeModel(body.modelId,settings.modelMultipliers);
    if(!selected || settings.disabledModels.includes(selected.id))return fail(409,'model_disabled');
    if(body.expectedPoints!==selected.multiplier)return fail(409,'coach_price_changed');
    options={limit:settings.dailyPoints};
    const config=await deps.config(selected);
    hold=await deps.reserve({userId:owner,requestId:body.requestId,modelId:selected.id,cost:selected.multiplier},options);
    if(!hold.ok)return fail(hold.status,hold.reason||hold.error||'coach_quota_unavailable');
    const signal=AbortSignal.timeout(23500);
    const result=await runVoiceTurn(turn,{
      makeId:deps.makeId, onProgress:progress?.record, onCheckpoint:value=>{newCheckpoint=value;},
      createConversation:args=>deps.model({...config,provider:selected.provider,signal,...args}),
      read,recommendation,
      search:q=>deps.search(q,{vectorId:process.env.VOICE_ASSISTANT_VECTOR_STORE_ID,
        getKey:async()=>selected.provider==='openai'?config.apiKey:(await deps.config(resolvePracticeModel('gpt-6-luna'))).apiKey,signal}),
    });
    const charged=await deps.commit(receipt(),options);
    if(!charged.ok)return fail(charged.status,charged.reason||charged.error||'coach_quota_unavailable');
    hold=null;
    const {limit,remaining,used,nextResetAt}=charged;
    return {status:200,body:{success:true,...result,trace:{...result.trace,provider:selected.provider,modelId:selected.id,model:result.model},modelId:selected.id,provider:selected.provider,quota:{limit,remaining,used,nextResetAt}}};
  } catch(error){
    logger?.warn?.('voice_assistant_request_failed',{stage:body?.mode==='assistant_action'?'action':'conversation'});
    const status=Number(error.status||error.statusCode);
    const safe=Number.isInteger(status)&&status>=400&&status<=599&&/^[a-z][a-z0-9_]{1,72}$/.test(error.code||'');
    const failure=fail(safe?status:502,safe?error.code:'assistant_unavailable');
    if(newCheckpoint) failure.body.checkpoint=newCheckpoint;
    return failure;
  } finally {
    await progress?.close();
    if(hold?.ok){try{await deps.release(receipt(),options);}catch{logger?.warn?.('voice_assistant_release_failed',{stage:'quota'});}}
  }
}
