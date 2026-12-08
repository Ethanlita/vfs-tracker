/** Authenticated chat/action dispatcher. Extract owner from the gateway once, never accept an owner from the body. */
import { randomUUID } from 'node:crypto';
import { resolvePracticeModel } from './practiceModels.mjs';
import { providerConfig } from './practiceCoachService.mjs';
import { readPracticeCoachSettings } from './practiceCoachSettings.mjs';
import { reservePracticeCoachPoints, commitPracticeCoachPoints, releasePracticeCoachPoints } from './practiceCoachQuota.mjs';
import { prepareRecommendation, guidanceFor } from './assistantRecommendation.mjs';
import { validateTurn, runVoiceTurn } from './voiceAssistant.mjs';
import { validateAssistantAttachments } from './assistantAttachments.mjs';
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
export function dispatchVoiceAssistant(body,owner,logger,deps=defaults) {
  return dispatch(body,owner,logger,deps,null);
}

/**
 * 专用 HTTP 入口在校验 Cognito 身份、解析 multipart 后调用；附件始终留在请求内存中。
 * 文件与可序列化的聊天正文分开传递，普通 API 和反馈/账户操作无法携带附件。
 */
export async function dispatchVoiceAssistantAttachments(body,owner,logger,files,deps=defaults) {
  if (!owner || typeof owner !== 'string') return fail(401,'authentication_required');
  if (body?.mode !== 'voice_assistant' || body.intent !== undefined || body.practiceRecord !== undefined || !Array.isArray(files) || !files.length)
    return fail(400,'invalid_assistant_request');
  return dispatch(body,owner,logger,deps,files);
}

async function dispatch(body,owner,logger,deps,files) {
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
    const turn=validateTurn(body,{ allowAttachmentOnly: files !== null });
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
    // 文件格式、原始字节和模型能力必须在占用点数或请求模型之前核验。
    const attachments=files ? validateAssistantAttachments(files,selected) : null;
    options={limit:settings.dailyPoints};
    const config=await deps.config(selected);
    hold=await deps.reserve({userId:owner,requestId:body.requestId,modelId:selected.id,cost:selected.multiplier},options);
    if(!hold.ok)return fail(hold.status,hold.reason||hold.error||'coach_quota_unavailable');
    // 原聊天走 29 秒的 API Gateway；附件走独立 HTTP 入口，预留原生计数和生成时间。
    const signal=AbortSignal.timeout(attachments ? 60000 : 23500);
    const result=await runVoiceTurn(turn,{
      makeId:deps.makeId, onProgress:progress?.record, onCheckpoint:value=>{newCheckpoint=value;},
      createConversation:args=>deps.model({...config,provider:selected.provider,signal,...args,
        ...(attachments && !args.compaction ? { attachments } : {})}),
      hasAttachments:Boolean(attachments), hasAudio:attachments?.some(file=>file.mimeType.startsWith('audio/')) ?? false,
      read,recommendation,
      // 附件派生的查询也不发送给其他供应商；检索站内随版本打包的公开语料。
      search:q=>deps.search(q,attachments ? {} : {vectorId:process.env.VOICE_ASSISTANT_VECTOR_STORE_ID,
        getKey:async()=>selected.provider==='openai'?config.apiKey:(await deps.config(resolvePracticeModel('gpt-6-luna'))).apiKey,signal}),
    });
    const charged=await deps.commit(receipt(),options);
    if(!charged.ok)return fail(charged.status,charged.reason||charged.error||'coach_quota_unavailable');
    hold=null;
    const {limit,remaining,used,nextResetAt}=charged;
    // 仅在模型完成整轮并成功结算后写入；失败或失去回执可单独用同一事件请求 ID 重试。
    const {recordRequested,...answer}=result;
    let practiceRecord;
    if(recordRequested && turn.practiceRecord){
      const {input}=turn.practiceRecord;
      practiceRecord={requestId:input.requestId,status:'retry'};
      try {
        const saved=await deps.store(owner,'events.record',input);
        if(typeof saved?.eventId==='string' && saved.eventId)practiceRecord={requestId:input.requestId,status:'saved',eventId:saved.eventId};
      }catch{logger?.warn?.('voice_assistant_practice_record_pending');}
      // 普通模型的自由文本可能提前宣称写入成功；失败时只呈现服务端能证实的结果。
      if(practiceRecord.status==='retry' && !recommendation)answer.reply='本轮练习已完成，记录尚未确认保存。可以重试保存记录。';
    }
    return {status:200,body:{success:true,...answer,...(practiceRecord?{practiceRecord}:{}),trace:{...result.trace,provider:selected.provider,modelId:selected.id,model:result.model},modelId:selected.id,provider:selected.provider,quota:{limit,remaining,used,nextResetAt}}};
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
