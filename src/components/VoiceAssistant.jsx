import { useCallback, useEffect, useRef, useState } from 'react';
import { lastVoiceTurn, restoreVoiceTurn } from '../utils/voiceThreadRollback.js';
import { appendChatFiles, attachmentModelIssue, trustedAttachmentEndpoint } from '../utils/voiceChatAttachments.js';
import { useAuth } from '../contexts/AuthContext.jsx';
import { useDocumentMeta } from '../hooks/useDocumentMeta.js';
import { assistantChat, assistantRequest } from '../utils/voiceAssistantClient.js';
import { requestPracticeCoach } from '../api.js';
import { practiceCoachCatalog } from '../utils/practiceCoachBridge.js';
import VoiceAssistantPlans from './VoiceAssistantPlans.jsx';
import VoiceFeedbackDialog from './VoiceFeedbackDialog.jsx';
import VoiceConversationView from './VoiceConversationView.jsx';
import { summarizeVoiceAttempt, useVoiceThreads } from '../hooks/useVoiceThreads.js';
import VoiceAssistantCapture from './VoiceAssistantCapture.jsx';
import VoicePracticeReceipt from './VoicePracticeReceipt.jsx';
import { buildVoicePracticeReceipt } from '../utils/voicePracticeReceipt.js';
import { selfReportText } from '../utils/guidedVoicePractice.js';
import { VOICE_MATERIALS } from '../utils/voiceAssistantAcoustics.js';
import { PRACTICE_FOCUS } from '../../lambda-functions/gemini-proxy/assistantListening.mjs';
import { EXERCISES, SKILLS, localDay, measuredEvidence, reviewableTake, chosenRatings, ratingsText } from './VoiceAssistantSkills.js';

const btn = 'rounded-lg border bg-white px-3 py-2 text-sm hover:border-violet-400 disabled:opacity-50';
const panel = 'space-y-3 rounded-xl border border-gray-200 bg-white p-5';
const allowedWrites = ['events.record','plan.create','plan.update','plan.delete'];
const uid = () => crypto.randomUUID();
const dayFormatter = new Intl.DateTimeFormat().resolvedOptions().timeZone;
async function getCatalog(owner) {
  const raw = await requestPracticeCoach({mode:'practice_coach_catalog'}, owner);
  const catalog = practiceCoachCatalog(raw);
  if (!catalog) return null;
  // 只给登录态聊天界面开放附件通道，嵌入的练习卡沿用其既有数据协议。
  const endpoint = trustedAttachmentEndpoint(raw.attachmentEndpoint);
  if (!endpoint) return catalog;
  return {...catalog, attachmentEndpoint: endpoint, models: catalog.models.map(m => {
    const types = raw.models.find(row => row?.id === m.id)?.attachmentTypes;
    return {...m, attachmentTypes: Array.isArray(types) ? types.filter(t => ['audio','image','document'].includes(t)) : []};
  })};
}
const diagnostic = error => error?.message || '请求失败，请再试一次。';
const recommendationIntent = 'exercise_recommendation';
const menuRecommendation = '用户选择了「推荐练习卡」。请结合本次可用测量和近期记录，推荐一项练习，并说明依据与下一遍怎样验证。';
const sampleRecommendation = '用户选择了「用这次测量推荐」。请根据这句朗读的测量推荐一项练习，并说明下一遍怎样验证。';

function recommendationObservations(row, previous, effort, preference, focus) {
  const a=row?.analysis;
  if(!a?.materialId || !a.algorithmVersion || !a.quality || !a.summary)return undefined;
  const material = VOICE_MATERIALS.find(m => m.id === a.materialId);
  return {materialId:a.materialId,algorithmVersion:a.algorithmVersion,current:measuredEvidence(a,material),
    ...(previous?{previous:measuredEvidence(previous.analysis,material)}:{}),
    ...chosenRatings(effort,previous ? preference : undefined), ...(focus ? {focus} : {})};
}

function recentRecommendationObservations(rows, drafts, active) {
  // 限于本次对话最近 24 小时，保留最新一遍的质量信息；较早的账户记录另由助手查询。
  const now=Date.now();
  const recent=rows.filter(row=>{
    const age=now-Date.parse(row.createdAt);
    return age>=0 && age<=24*60*60*1000;
  });
  const row=recent.at(-1);
  if(!row?.analysis)return undefined;
  const previous=reviewableTake(row.analysis) && recent.slice(0,-1).reverse().find(r=>reviewableTake(r.analysis) &&
    r.analysis.materialId===row.analysis.materialId && r.analysis.algorithmVersion===row.analysis.algorithmVersion);
  const saved=[...drafts.values()].reverse().find(d=>d.payload?.details?.rounds?.at(-1)?.id===row.id)?.payload.details;
  const effort=active?.itemId===row.itemId ? active.effort : saved?.effort;
  // 单遍费力度随最新录音。只有刚才回听的同一对录音才沿用已填偏好。
  const compared=saved?.rounds?.filter(r=>r.usable && r.materialId===row.materialId && r.algorithmVersion===row.analysis.algorithmVersion);
  const preference=previous && compared?.at(-2)?.id===previous.id ? saved.preference : undefined;
  return recommendationObservations(row,previous,effort,preference);
}

function guidedSummary(guided) {
  const values = list => (list || []).map(value => Number.isFinite(value) ? Number(value.toFixed(2)) : '缺测').join('、');
  if (guided.mode === 'breathing') return '本人确认完成 ' + guided.completedSteps + ' 步，体感为' + ({easy:'轻松',some:'稍费力',high:'很费力或头晕',pain:'疼痛'}[guided.comfort] || '尚未填写') + '。';
  if (guided.mode === 'scale') return '逐级目标 Hz ' + values(guided.targetsHz) + '，实测 Hz ' + values(guided.measuredHz) + '。';
  if (guided.mode === 'onset') return '两遍电平上升时间（ms）' + values(guided.riseMs) + '，周期性 ' + values(guided.periodicity) + '。';
  return '';
}
function turnEvidence(response, observations) {
  const evidence = { observations, sources: response.citations?.map(({id,title}) => ({id,title})) };
  // Retain bounded excerpts alongside the assistant's answer. Current account data is queried again on demand.
  const calls = (response.trace?.calls || []).map(({name,result}) => ({name, excerpt:JSON.stringify(result ?? null).slice(0,1200)}));
  if (calls.length) evidence.tools = calls.slice(0,5);
  if (!observations && !evidence.sources?.length && !calls.length) return '';
  const text = JSON.stringify(evidence);
  return text.length <= 8192 ? text : text.slice(0,8100) + '…（资料节选）';
}
function usableCheckpoint(value, historyLength) {
  return value?.version === 1 && Number.isSafeInteger(value.coveredMessages) &&
    value.coveredMessages > 0 && value.coveredMessages <= historyLength &&
    typeof value.summary === 'string' && value.summary.trim().length > 0 && value.summary.length <= 12000;
}
function eventMetrics(analysis) {
  const {summary,quality,durationSec}=analysis;
  return {f0MedianHz:summary.medianF0Hz, f0P10Hz:summary.p10F0Hz ?? null, f0P90Hz:summary.p90F0Hz ?? null,
    relativeLevelDb:summary.rmsDbfs,coverage:quality.voicedCoverage,longestVoicedSec:summary.longestVoicedSec,durationSeconds:durationSec};
}
function manifest(rows) {
  return rows.map(r=>({
    id:r.id,itemId:r.itemId,materialId:r.materialId,status:r.status,recordingId:r.id,createdAt:r.createdAt,
    ...(r.analysis ? {algorithmVersion:r.analysis.algorithmVersion,usable:r.status === 'analyzed',metrics:eventMetrics(r.analysis)}: {})
  }));
}
function Proposal({action,disabled,proposalId,receipt,onApply,onSaved}) {
  const [json,setJson]=useState(()=>JSON.stringify(action.input || {},null,2));
  const [problem,setProblem]=useState('');
  const saved=Boolean(receipt);
  const [editing,setEditing]=useState(false);
  if (!allowedWrites.includes(action.operation)) return null;
  const draft=action.input || {};
  return <section className="mt-2 space-y-2 rounded-lg border border-violet-200 bg-white p-3">
    <strong>{action.label || '核对操作'}</strong>
    <p className="text-sm">{action.operation==='events.record'
      ? [draft.date,draft.type,draft.details?.notes || draft.details?.practiceContent || draft.details?.location].filter(Boolean).join(' · ')
      : [draft.plan?.title || draft.planId,...(draft.plan?.items || []).map(i=>i.title)].filter(Boolean).join(' · ')}</p>
    <button className={btn} disabled={saved || disabled} onClick={()=>setEditing(!editing)}>{editing?'收起详情':'查看或修改全部字段'}</button>
    {editing && <label className="block text-sm">待提交内容<textarea className="block w-full rounded border p-2 font-mono" rows="7" value={json} onChange={e=>{setJson(e.target.value);}} /></label>}
    <button className={btn} disabled={disabled || saved} onClick={async()=>{
      try {
        setProblem('');const input=JSON.parse(json);if (!input || Array.isArray(input) || typeof input!=='object') throw Error('请输入有效的字段对象。');
        await onApply(action.operation,input,proposalId);onSaved();
      }catch(e){setProblem(diagnostic(e));}
    }}>{saved?'已提交':action.operation==='plan.delete'?'确认删除这个计划':'确认保存'}</button>
    {problem && <p role="alert">{problem}</p>}
  </section>;
}
export function VoiceAssistantWorkspace(props) {
  const threads=useVoiceThreads(props.ownerId);
  return <VoiceThreadWorkspace key={props.ownerId+':'+threads.activeId} {...props} threads={threads} />;
}
function VoiceThreadWorkspace({ownerId,request:customRequest,chat:customChat,loadCatalog=getCatalog,threads}) {
  const request=useCallback((op,input)=>customRequest?customRequest(op,input):assistantRequest(op,input,ownerId),[customRequest,ownerId]);
  const chat=useCallback((input,options)=>customChat?customChat(input,options):assistantChat(input,ownerId,options),[customChat,ownerId]);
  const [tab]=useState(()=>threads.initialThread);
  const {saveThread}=threads;
  const [conversation,setConversation]=useState(tab.conversation || []);
  const [history,setHistory]=useState(tab.history || []);
  const [draft,setDraft]=useState(tab.draft || '');
  const [files,setFiles]=useState([]);
  const [fileProblem,setFileProblem]=useState('');
  const fileRequest=useRef(null);
  const [pending,setPending]=useState('');
  const [compacting,setCompacting]=useState(false);
  const [progress,setProgress]=useState([]);
  const [chatPending,setChatPending]=useState(false);
  const [panelVersion,setPanelVersion]=useState(0);
  const [retryLoad,setRetryLoad]=useState(false);
  const [recommendationRetry,setRecommendationRetry]=useState(tab.recommendationRetry || null);
  const [feedback,setFeedback]=useState(null);
  const [checkpoint,setCheckpoint]=useState(()=>usableCheckpoint(tab.checkpoint,history.length) ? tab.checkpoint : null);
  const [skillAfterId,setSkillAfterId]=useState(tab.skillAfterId || '');
  const [state,setState]=useState(null);
  const [catalog,setCatalog]=useState(null);
  const [model,setModel]=useState('');
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [subBusy,setSubBusy]=useState(false);
  const [view,setView]=useState(tab.view || '');
  const [flow,setFlow]=useState(tab.flow || null);
  const [attempts,setAttempts]=useState(()=> (tab.attempts || []).map(row=>row.status==='analyzing'
    ? {...row,status:'interrupted',error:'页面上次关闭时仍在处理，请重新录制。'} : row));
  const [opening,setOpening]=useState(false);
  const [todayOpen,setTodayOpen]=useState(false);
  const [day,setDay]=useState(localDay);
  const startId=tab.id;
  const plans=useRef(null);
  const lock=useRef(false);
  const alive=useRef(true);
  const latestState=useRef(null);
  const audit=useRef(tab.audit || []);
  const attemptsRef=useRef(attempts);
  const retryTurn=useRef(null);
  const progressRequest=useRef(null);
  const eventDrafts=useRef(new Map(tab.drafts || []));
  const previousDay=useRef(day);
  const allBusy=busy||subBusy||opening;
  const selected=catalog?.models.find(r=>r.id===model && r.available);
  function receiveState(next) {latestState.current=next;setState(next);}
  useEffect(()=>{
    saveThread({id:startId,history,conversation,flow,view,attempts,draft,checkpoint,skillAfterId,recommendationRetry,
      audit:audit.current,drafts:[...eventDrafts.current]});
  },[saveThread,startId,history,conversation,flow,view,attempts,draft,checkpoint,skillAfterId,recommendationRetry,state,busy]);
  useEffect(()=>{
    const openHash=()=>{if(window.location.hash==='#assistant-feedback')setFeedback({reply:null});};
    openHash();window.addEventListener('hashchange',openHash);
    return ()=>window.removeEventListener('hashchange',openHash);
  },[]);
  useEffect(()=>{
    alive.current=true;let current=true;
    async function open() {
      setOpening(true);
      const [data,models]=await Promise.allSettled([request('state.get',{}),loadCatalog(ownerId)]);
      if (!current) return;
      if (data.status==='fulfilled') {latestState.current=data.value;setState(data.value);}
      if (models.status==='fulfilled' && models.value) {
        const c=models.value;setCatalog(c);setModel(c.models.find(r=>r.id===tab.recommendationRetry?.modelId && r.available)?.id ||
          c.models.find(r=>r.id===c.defaultModelId && r.available)?.id || c.models.find(r=>r.available)?.id || '');
      }
      if(data.status==='rejected'||models.status==='rejected'||!models.value){setRetryLoad(true);setError('账户计划或模型额度未能载入。');}
      setOpening(false);
    }
    void open(); const tick=()=>setDay(localDay());const timer=setInterval(tick,60000);
    document.addEventListener('visibilitychange',tick);
    return ()=>{current=false;alive.current=false;fileRequest.current?.abort();clearInterval(timer);document.removeEventListener('visibilitychange',tick);};
  },[ownerId,request,loadCatalog,tab]);
  function note(content) {setConversation(v=>[...v,{id:uid(),role:'notice',content}]);}
  function log(name,data) {audit.current.push({at:new Date().toISOString(),name,data});}
  async function call(op,payload) {
    try {const result=await request(op,payload);log(op,{input:payload,result});return result;}
    catch(e){log(op,{input:payload,error:diagnostic(e)});throw e;}
  }
  async function loadWorkspace() {
    if (lock.current) return;lock.current=true;setBusy(true);
    try {setError('');const data=await call('state.get',{});receiveState(data);
      const c=await loadCatalog(ownerId);if(c){setCatalog(c);setModel(v=>c.models.find(r=>r.id===v && r.available)?.id || c.models.find(r=>r.available)?.id || '');setRetryLoad(false);}
    }catch(e){setError(diagnostic(e));}finally{lock.current=false;if(alive.current)setBusy(false);}
  }
  /**
   * 给手动打开的功能留一个时间线位置，保留它的重新打开入口。
   * @param {object} action 本地选中的功能。@returns {string} 卡片的消息锚点。
   */
  function addSkillCard(action) {
    const id=uid();
    setConversation(rows=>[...rows,{id,role:'skill',content:action.label,actions:[action]}]);
    return id;
  }

  /** 准备本轮采集状态；录音仍由用户点击卡片后开始。 */
  function startFlow(skill,exercise,session,item,forRecommendation=false) {
    const next={skill,exercise,...(forRecommendation?{forRecommendation:true}:{}),sessionId:session?.id || uid(),itemId:item?.id || uid(),planId:session?.planId,
      linked:!!session,date:session?.date || localDay(),eventRequestId:uid()};
    setSubBusy(false);setView('capture');setFlow(next);
    log('skill.start',{skill,exerciseId:exercise?.id,sessionId:next.sessionId,itemId:next.itemId});setError('');
    return next;
  }

  /**
   * 将已识别的功能展示在指定回复或本地卡片内。
   * @param {object} action 已识别的功能动作。@param {string} anchorId 所属时间线项。
   * @param {boolean} startToday 用户是否主动选择了开始今天的练习。
   * @returns {object|null} 新创建的采集上下文，供本轮反馈快照使用。
   */
  function openSkill(action,anchorId,startToday=false) {
    const {skill,cardId}=action;
    setSkillAfterId(anchorId);
    setTodayOpen(skill==='today_practice' && startToday);
    if(skill===recommendationIntent || skill==='plan_management' || skill==='today_practice') {
      setFlow(null);
      setView(skill===recommendationIntent?'cards':'plans');
      return null;
    }
    const exercise=skill==='interactive_practice' ? EXERCISES.find(card=>card.id===cardId) || EXERCISES[0] : null;
    return startFlow(skill,exercise,undefined,undefined,skill==='sentence_analysis' && action.forRecommendation===true);
  }

  /** 用户从菜单选择功能或重新打开历史卡片时，在该时间线位置显示内容。 */
  function launch(skill,cardId,anchorId,sourceAction) {
    if(allBusy || lock.current)return;
    if(skill===recommendationIntent) {
      if(view!=='capture' && view!=='plans') {
        setSkillAfterId(anchorId || '');setFlow(null);setView('cards');
      }
      const observations=recentRecommendationObservations(attemptsRef.current,eventDrafts.current,flow);
      void send(menuRecommendation,observations,{});
      return;
    }
    setRecommendationRetry(null);setError('');
    const definition=SKILLS.find(row=>row.id===skill);
    if(!definition)return;
    const exercise=skill==='interactive_practice' && EXERCISES.find(card=>card.id===cardId);
    const action={...sourceAction,type:'skill',skill,label:exercise?.title || definition.label,...(exercise?{cardId:exercise.id}:{})};
    openSkill(action,anchorId || addSkillCard(action),true);
  }
  useEffect(()=>{
    if(view==='plans' && todayOpen && state && plans.current) {
      setTodayOpen(false);void plans.current.startToday();
    }
  },[todayOpen,view,state]);
  useEffect(()=>{
    if(previousDay.current!==day){previousDay.current=day;setTodayOpen(false);}
  },[day]);

  function addFiles(input) {
    if(allBusy || lock.current)return;
    try {setFiles(appendChatFiles(files,input));setFileProblem('');}
    catch(e){setFileProblem(diagnostic(e));}
  }
  function removeFile(id) {
    setFiles(queue=>queue.filter(entry=>entry.id!==id));
    setFileProblem('');
  }

  async function send(message,observations,recommendation,chosenFiles=[],record) {
    const attached=chosenFiles.length>0;
    const content=message.trim() || (attached?'请分析本轮附件。':'');
    if(!content || lock.current) return;
    if(recommendation && ['high','pain'].includes(flow?.effort)) {
      setRecommendationRetry(null);setError('你刚标记了很费力或疼痛。先结束这轮并休息。');return;
    }
    if(!selected){setError('请先选择已启用的教练模型。');return;}
    if(!recommendation && catalog?.quota && catalog.quota.remaining < selected.multiplier){setError('当前额度不足。可更换模型，或点开额度圆环查看恢复时间。');return;}
    if(attached) {
      const problem=attachmentModelIssue(selected,chosenFiles);
      if(problem || !trustedAttachmentEndpoint(catalog?.attachmentEndpoint)){setFileProblem(problem || '附件发送通道不可用。');return;}
    }
    const key=JSON.stringify([model,selected.multiplier,content,observations,history.length,recommendation?.itemId,record?.payload,...chosenFiles.map(f=>f.id)]);
    let requestId;
    if(recommendation) {
      requestId=recommendationRetry?.key===key ? recommendationRetry.requestId : uid();
      setRecommendationRetry({key,requestId,modelId:model,message:content,observations,...recommendation,...(record?{record}:{})});
    }else{
      if(retryTurn.current?.key!==key)retryTurn.current={key,id:uid()};
      requestId=retryTurn.current.id;
      setPending(content);
    }
    const rollback={historyStart:history.length,auditStart:audit.current.length,attemptCount:attemptsRef.current.length,
      draftCount:eventDrafts.current.size,...(recommendation ? {draft} : {}),view,flow,skillAfterId};
    const progressToken={};progressRequest.current=progressToken;
    lock.current=true;setBusy(true);setChatPending(true);setProgress([]);setError('');
    try {
      const payload={message:content,modelId:model,expectedPoints:selected.multiplier,timezone:dayFormatter,localDate:localDay(),
        ...(recommendation?{intent:recommendationIntent}:{}),requestId,history:history.slice(checkpoint?.coveredMessages || 0),...(checkpoint?{checkpoint}:{}),...(observations?{observations}: {})};
      if(record){
        payload.practiceRecord={skill:record.flow.skill,input:record.payload,...(record.steps?{steps:record.steps}:{}),...(record.breathing?{breathing:record.breathing}:{})};
        // 即使保存后的网络应答丢失，下一次操作也复用完全相同的事件内容和幂等键。
        eventDrafts.current.set(record.key,record);
      }
      const sentHistory=payload.history;
      log('assistant.chat.request',{message:content,modelId:model,expectedPoints:selected.multiplier,timezone:dayFormatter,
        localDate:payload.localDate,requestId,...(recommendation?{intent:recommendationIntent}:{}),...(observations?{observations}:{}),
        historyFrom:checkpoint?.coveredMessages || 0,historyLength:sentHistory.length});
      if(attached)fileRequest.current=new AbortController();
      const response=await chat(payload,{...(attached?{attachments:chosenFiles.map(f=>f.file),
        attachmentEndpoint:catalog.attachmentEndpoint,signal:fileRequest.current.signal}:{}),onProgress:steps=>{
        if(alive.current && progressRequest.current===progressToken)setProgress(steps);
      },onCheckpoint:next=>{
        if(alive.current && usableCheckpoint(next,history.length)){
          setCheckpoint(next);
          setCompacting(true);
        }
      }});
      if(response.success===false || typeof response.reply!=='string')throw Error(response.error || '模型没有返回有效回复。');
      if(!alive.current)return;
      const answer={id:uid(),role:'assistant',content:response.reply,...(recommendation?{intent:recommendationIntent}:{}),
        model:response.model || model,rollback,actions:Array.isArray(response.actions)?response.actions.filter(Boolean):[],citations:response.citations || [],toolActivity:response.toolActivity || []};
      const trace=response.trace?{...response.trace,context:{...response.trace.context,history:undefined,
        historyFrom:checkpoint?.coveredMessages || 0,historyLength:sentHistory.length}}:undefined;
      // 附件轮次只审计状态和模型名称；原件及供应商输入不进入反馈和恢复快照。
      log('assistant.chat.result',{requestId,result:attached?{success:true,model:answer.model}:{...response,trace}});
      // 仅处理刚收到的动作。保留正在采集的录音或计划编辑器，刷新历史不会重启动作。
      const suggested=answer.actions.find(action=>action.type==='skill' && SKILLS.some(row=>row.id===action.skill));
      if(recommendation && suggested && !(suggested.skill==='interactive_practice' && EXERCISES.some(card=>card.id===suggested.cardId)) &&
        !(suggested.skill==='sentence_analysis' && suggested.forRecommendation))throw Error('没有收到可开始的练习卡，请重试推荐。');
      const recordResult=record && response.practiceRecord?.requestId===record.payload.requestId ? response.practiceRecord : null;
      const saved=recordResult?.status==='saved' && typeof recordResult.eventId==='string' && Boolean(recordResult.eventId);
      if(record && !recordResult)eventDrafts.current.delete(record.key);
      if(recordResult?.status==='retry'){
        eventDrafts.current.set(record.key,record);
        answer.actions.push({type:'retry_practice_record',key:record.key});
      }
      let replyFlow=flow;
      const replaceSample=Boolean(recommendation?.itemId && recommendation.itemId===flow?.itemId && flow.forRecommendation
        && (!record || saved) && suggested?.skill==='interactive_practice');
      const mayOpen=replaceSample || (view!=='capture' && view!=='plans');
      if(suggested && mayOpen)replyFlow=openSkill(suggested,answer.id);
      else if(recommendation && mayOpen){
        replyFlow=null;setView('');setFlow(null);setSkillAfterId('');
      }
      answer.boundary=boundary(response.model || model,replyFlow);
      if(usableCheckpoint(response.checkpoint,history.length))setCheckpoint(response.checkpoint);
      answer.contextUsage=response.contextUsage;
      const evidence=turnEvidence(attached?{citations:response.citations}:response,observations);
      const turns=recommendation ? [answer] : [{id:uid(),role:'user',content,...(attached?{attachmentCount:chosenFiles.length}:{})},answer];
      setConversation(v=>[...v,...turns]);
      setHistory(v=>[...v,{role:'user',content},{role:'assistant',content:response.reply,...(evidence?{evidence}:{})}]);
      if(saved){
        // 服务端事件回执来自鉴权写入结果，重放历史回复不会再次执行。
        log('events.record',{input:record.payload,result:{eventId:recordResult.eventId}});
        await showRecord(record,recordResult.eventId);
        // 自选朗读可继续录第二遍和回听；同一张已保存的卡只会产生一个事件。
        if((!suggested || !mayOpen) && (record.flow.skill!=='sentence_analysis' || record.flow.linked || recommendation))
          closeRecordedCard(record.flow);
      }
      if(response.quota)setCatalog(c=>({...c,quota:response.quota}));
      if(!recommendation)setDraft('');
      if(attached){setFiles([]);setFileProblem('');}
      setRecommendationRetry(null);retryTurn.current=null;
    }catch(e){if(alive.current && usableCheckpoint(e.checkpoint,history.length))setCheckpoint(e.checkpoint);log('assistant.chat.error',{requestId,error:diagnostic(e)});if(alive.current)setError(diagnostic(e));}
    finally{fileRequest.current=null;progressRequest.current=null;lock.current=false;if(alive.current){setBusy(false);setPending('');setCompacting(false);setProgress([]);setChatPending(false);}}
  }
  const latestTurn=lastVoiceTurn(conversation,history,checkpoint,audit.current);
  function rollbackTurn(id) {
    if(allBusy || lock.current || !latestTurn?.marker || latestTurn.id!==id)return;
    const before=restoreVoiceTurn(latestTurn,{conversation,history,draft,attempts:attemptsRef.current,
      audit:audit.current,drafts:eventDrafts.current});
    audit.current=before.audit;eventDrafts.current=before.drafts;attemptsRef.current=before.attempts;
    setConversation(before.conversation);setHistory(before.history);setAttempts(before.attempts);setDraft(before.draft);
    setFlow(before.flow);setView(before.view);setSkillAfterId(before.skillAfterId);setPanelVersion(v=>v+1);
    setFiles([]);setFileProblem('');
    setFeedback(null);setTodayOpen(false);setRecommendationRetry(null);retryTurn.current=null;setError('');
  }
  function deleteThread(id) {
    if(allBusy || lock.current)return false;
    const removed=threads.deleteThread(id);
    if(!removed)setError('这条对话未能从本标签页删除，请重试。');
    return removed;
  }
  function updateAttempt(row) {
    const existing=attemptsRef.current;const i=existing.findIndex(r=>r.id===row.id);
    const next=i<0?[...existing,row]:existing.map((r,j)=>i===j?row:r);attemptsRef.current=next;setAttempts(next);
    log('audio.'+row.status,summarizeVoiceAttempt(row));
  }
  async function apply(operation,input,requestId) {
    if(lock.current)throw Error('正在处理上一项。');
    lock.current=true;setBusy(true);
    try{
      if(!allowedWrites.includes(operation))throw Error('此操作不受支持。');
      if(operation==='events.record'){
        const data=await call(operation,{type:input.type,date:input.date,details:input.details,requestId});
        note('事件已保存。记录编号 '+data.eventId);return;
      }
      const current=latestState.current;
      if(!current)throw Error('请先重新读取计划。');
      const result=await call(operation,{...(operation==='plan.delete'?{planId:input.planId}:{plan:input.plan}),expectedRevision:Number.isInteger(input.expectedRevision)?input.expectedRevision:current.revision});
      receiveState(result);note('练习计划已更新。');
    }finally{lock.current=false;if(alive.current)setBusy(false);}
  }
  /** 仅为本轮可完成的任务准备摘要，模型决定提交后复用同一快照重试。 */
  function makeRecord(capture) {
    if(!capture)return undefined;
    const {flow:f,rows,effort,preference,interrupted,guided,selfReport}=capture;
    const key=f.sessionId+':'+f.itemId+(interrupted?':paused':'');
    const existing=eventDrafts.current.get(key);
    if(existing?.eventId)return undefined;
    if(existing?.receiptTemplate)return existing;
    const good=rows.filter(r=>r.analysis && r.status === 'analyzed');
    const a=good.at(-1)?.analysis, isPractice=f.skill==='interactive_practice';
    const roundList=manifest(rows);
    const title = f.skill === 'interactive_test' ? '持续元音与固定朗读' : isPractice ? f.exercise.title : '指定句朗读';
    const notes = [title, interrupted ? '用户提前结束，本次费力度：'+effort : '',
      guided ? guided.version+' · '+guidedSummary(guided) : '完成 '+good.length+' 次有效采集。'];
    const reports = rows.flatMap((row,index)=>row.selfReport ? ['第 '+(index+1)+' 遍 '+selfReportText(row.selfReport)] : []);
    // Keep the most recent observations inside the event note limit, including when there were many retries.
    if(reports.length) notes.push(...reports.slice(-8));
    else if(selfReport) notes.push(selfReportText(selfReport));
    const details={
      notes:notes.filter(Boolean).join(' ').slice(0,1500),
      ...(isPractice?{practiceContent:f.exercise.title,exerciseId:f.exercise.id}:{}),
      ...(a?{materialId:a.materialId,algorithmVersion:a.algorithmVersion,
        durationSeconds:a.durationSec,coverage:a.quality.voicedCoverage,
        metrics:eventMetrics(a)}:{}),
      ...chosenRatings(effort,preference),rounds:roundList
    };
    const payload=existing?.payload || {type:isPractice?'self_practice':'self_test',date:f.date || localDay(),details,requestId:f.eventRequestId || uid(),
      ...(f.linked && !interrupted?{link:{sessionId:f.sessionId,itemId:f.itemId,...(f.planId?{planId:f.planId}:{})}}:{})};
    return {key,flow:f,interrupted,payload,
      ...(guided?.mode==='breathing' ? {breathing:{itemId:f.itemId,completedSteps:guided.completedSteps}} : {}),...(capture.steps?{steps:capture.steps}:{}),
      receiptTemplate:buildVoicePracticeReceipt({title,notes:payload.details.notes,rows})};
  }

  async function showRecord(draft,eventId) {
    const {flow:f,payload,interrupted}=draft;
    if(typeof eventId!=='string' || !eventId)throw Error('没有收到练习记录编号。');
    eventDrafts.current.set(draft.key,{...draft,eventId});
    const report={id:uid(),role:'assistant',model:'本机练习记录',
      content:'已保存本次'+(payload.type==='self_practice'?'练习':'测试')+'事件。记录编号 '+eventId,
      receipt:{...draft.receiptTemplate,eventId},boundary:boundary('local')};
    setConversation(messages=>messages.some(m=>m.receipt?.eventId===eventId)?messages:[...messages,report]);
    if(!f.linked)return;
    if(interrupted){note('这项练习已暂停，可以在「今天的练习」里继续。');return;}
    try {
      const current=await call('state.get',{}), sess=current.session;
      if(sess?.id!==f.sessionId || sess.completedItemIds.includes(f.itemId)){receiveState(current);return;}
      const completed=[...sess.completedItemIds,f.itemId], next=sess.items.find(it=>!completed.includes(it.id));
      const merged=new Map([...(sess.rounds || []),...payload.details.rounds].map(r=>[r.id,r]));
      const revised={...sess,completedItemIds:completed,rounds:[...merged.values()]};
      if(next)revised.activeItemId=next.id;else delete revised.activeItemId;
      receiveState(await call('session.save',{expectedRevision:current.revision,session:revised}));
    }catch{note('事件已保存，计划进度将在打开「今天的练习」时按事件核对。');}
  }
  function closeRecordedCard(f) {
    if(flow?.itemId!==f.itemId || flow.sessionId!==f.sessionId)return;
    setFlow(null);setView(f.linked?'plans':'');
    if(f.linked)setSkillAfterId(addSkillCard({type:'skill',skill:'today_practice',label:'今天的练习'}));
  }
  async function saveRecordDraft(draft) {
    if(lock.current || !draft)return;
    lock.current=true;setBusy(true);
    try{
      eventDrafts.current.set(draft.key,draft);
      const {eventId}=await call('events.record',draft.payload);
      await showRecord(draft,eventId);
      closeRecordedCard(draft.flow);
    }finally{lock.current=false;if(alive.current)setBusy(false);}
  }
  function boundary(modelId=model,activeSkill=flow) {
    return {auditEnd:audit.current.length, recordedAt:new Date().toISOString(),modelId,
      workspace:latestState.current,activeSkill,day};
  }
  const reply=feedback?.reply, cutoff=reply?.boundary;
  const messagesThroughReply=reply?conversation.slice(0,conversation.findIndex(row=>row.id===reply.id)+1):[];
  const toolsThroughReply=cutoff?audit.current.slice(0,cutoff.auditEnd):[];
  const audioRows=new Map();
  for(const entry of toolsThroughReply){
    if(entry.name.startsWith('audio.') && entry.data?.id)audioRows.set(entry.data.id,entry.data);
  }
  const scopedAttempts=[...audioRows.values()].map(row=>({...row,blob:attemptsRef.current.find(a=>a.id===row.id)?.blob}));
  const visitedSessions=new Set(toolsThroughReply.filter(entry=>entry.name==='skill.start').map(entry=>entry.data.sessionId));
  const savedSession=cutoff?.workspace?.session;
  const sessionRounds=visitedSessions.has(savedSession?.id) ? savedSession?.rounds || [] : [];
  const contextComplete=sessionRounds.every(row=>audioRows.has(row.recordingId || row.id));
  function makeSnapshot(){
    return {schemaVersion:1,sessionId:startId,recordedAt:cutoff?.recordedAt,localDate:cutoff?.day,timezone:dayFormatter,
      conversation:messagesThroughReply.map(row=>{const message={...row};delete message.boundary;delete message.rollback;return message;}),toolCalls:toolsThroughReply,
      workspace:cutoff?.workspace,activeSkill:cutoff?.activeSkill,recordings:scopedAttempts.map(summarizeVoiceAttempt),
      modelId:cutoff?.modelId,contextScope:cutoff?'through-selected-reply':'conversation-only'};
  }
  /** 在用户点击时锁定此卡片的白名单摘要，供预览、提交及失败重试共用。 */
  function openCardFeedback(practiceCard) {
    setFeedback({cardSnapshot:{schemaVersion:1, sessionId:startId, recordedAt:new Date().toISOString(),
      contextScope:'selected-practice-card', feedbackTarget:{kind:'practice-card', threadId:startId,
        anchorId:skillAfterId, sessionId:flow.sessionId, itemId:flow.itemId}, practiceCard}});
  }
  const skillPanel=<>
    {view==='cards' && <section className={panel} aria-label="推荐练习卡">
      <h2 className="text-xl font-semibold">推荐练习卡</h2>
      {busy ? <p role="status">正在查看可用的声音测量和近期记录…</p> :
        !recommendationRetry && <button type="button" className="btn-primary" onClick={()=>launch(recommendationIntent,undefined,skillAfterId)}>
          根据声音状态推荐{selected?' · 模型选卡 '+selected.multiplier+' 点':''}
        </button>}
    </section>}
    {view==='plans' && <VoiceAssistantPlans key={panelVersion} ref={plans} state={state} day={day} request={call} exercises={EXERCISES}
      busy={busy||opening} onBusyChange={setSubBusy} onStateChange={receiveState} onError={setError}
      onStart={({session,item})=>{const ex=EXERCISES.find(e=>e.id===item.exerciseId);if(ex)startFlow('interactive_practice',ex,session,item);
        else setError('当前版本无法打开该计划项目。请在计划编辑器中选择支持的练习卡。');}}/>}
    {view==='capture' && flow && <VoiceAssistantCapture key={flow.itemId+':'+panelVersion} flow={flow} attempts={attempts} busy={allBusy} onFeedback={openCardFeedback}
      recommendationCost={selected?.multiplier} onEffortChange={effort=>setFlow(f=>f?{...f,effort}:f)}
      onRecommend={(current,previous,effort,preference,capture,focus)=>send(sampleRecommendation+(focus ? '这次想听'+PRACTICE_FOCUS[focus]+'。' : ''),
        recommendationObservations(current,previous,effort,preference,focus),{itemId:flow.itemId},[],makeRecord(capture))}
      onAttempt={updateAttempt} onAskWord={(message,capture)=>send(message,undefined,undefined,[],makeRecord(capture))} onClose={()=>{setView('');setFlow(null);}}
      onAsk={(obs,self,capture)=>{
        const material = VOICE_MATERIALS.find(m=>m.id===obs.materialId);
        return send('我读了「'+(material?.text || obs.materialId)+'」。'+(obs.focus ? '这次想听'+PRACTICE_FOCUS[obs.focus]+'。' : '')+ratingsText(self)+selfReportText(self.selfReport)+
          '请根据这轮实测，给我一个下一遍可以尝试的动作，并告诉我回听时听哪里。',obs,undefined,[],makeRecord(capture));
      }}/>}
  </>;
  function retryRecommendation() {
    if(!recommendationRetry)return;
    const {message,observations,itemId,record}=recommendationRetry;
    void send(message,observations,itemId?{itemId}:{},[],record);
  }
  function closeFeedback(){
    setFeedback(null);
    if(window.location.hash==='#assistant-feedback')window.history.replaceState(window.history.state,'',window.location.pathname+window.location.search);
  }
  return <VoiceConversationView threads={threads.threads} activeId={startId} onSelect={threads.selectThread} onNew={threads.newThread}
    onDeleteThread={deleteThread} onRollback={rollbackTurn} latestModelReplyId={latestTurn?.id}
    rollbackId={latestTurn?.marker?latestTurn.id:undefined} rollbackReason={latestTurn?.reason}
    progress={progress} chatPending={chatPending}
    conversation={conversation} draft={draft} onDraft={setDraft} onSend={()=>send(draft,undefined,undefined,files)}
    files={files} fileProblem={fileProblem} onAddFiles={addFiles} onRemoveFile={removeFile} model={model} onModel={setModel}
    catalog={catalog} disabled={allBusy} busy={busy} canSend={Boolean(selected)}
    error={error || (recommendationRetry && !busy && !opening?'上次推荐尚未完成，可以继续。':'')}
    onRetry={retryLoad?loadWorkspace:recommendationRetry?retryRecommendation:undefined} retryLabel={retryLoad?undefined:'重试推荐'}
    onFeedback={m=>setFeedback({reply:m || null})} onLaunch={launch} skillAfterId={skillAfterId} skillPanel={view?skillPanel:null}
    skillKey={flow?.itemId || view} storageWarning={threads.storageIssue?'本标签页存储空间不足或不可用。刷新可能丢失新内容。':''}
    pendingMessage={pending} compacting={compacting} renderActions={m=>m.receipt ? <VoicePracticeReceipt receipt={m.receipt} attempts={attempts}/> : m.actions?.map((action,i)=>action.type==='skill' && SKILLS.some(s=>s.id===action.skill)
            ? (view && m.id===skillAfterId ? null :
              <button type="button" className={btn} key={i} disabled={allBusy} onClick={()=>launch(action.skill,action.cardId,m.id,action)}>
                {view==='capture' || view==='plans'?'切换到':'打开'}{action.label || '练习卡'}
              </button>)
            : action.type==='retry_practice_record' && !eventDrafts.current.get(action.key)?.eventId ? <div key={i} role="status" className="space-y-1">
              <p>练习记录还未确认保存。</p><button className={btn} disabled={allBusy}
                onClick={()=>saveRecordDraft(eventDrafts.current.get(action.key)).catch(e=>setError(diagnostic(e)))}>重试保存记录</button>
            </div> : action.type==='proposal' ? <Proposal key={i} action={action} disabled={allBusy} proposalId={m.id} receipt={m.submitted} onApply={apply}
              onSaved={()=>setConversation(v=>v.map(row=>row.id===m.id?{...row,submitted:true}:row))}/> : null)}>
    {feedback && <VoiceFeedbackDialog key={startId+':'+(feedback.cardSnapshot?.feedbackTarget.itemId || reply?.id || 'history')}
      cardSnapshot={feedback.cardSnapshot} reply={reply} threadId={startId}
      onClose={closeFeedback} request={request} sessionId={startId} attempts={scopedAttempts}
      missingAudio={scopedAttempts.some(a=>a.hasRecording && !a.blob)} contextComplete={contextComplete}
      textOnly={!cutoff} makeSnapshot={makeSnapshot} busy={busy||opening} onBusyChange={setSubBusy}/>}
  </VoiceConversationView>;
}
export default function VoiceAssistant() {
  useDocumentMeta({title:'交互式练声助手',description:'对话、测试、练习计划和按句回听。'});
  const {user}=useAuth();const owner=user?.userId || user?.attributes?.sub;
  return owner?<VoiceAssistantWorkspace key={owner} ownerId={owner}/>:<p>请登录后打开练声助手。</p>;
}
