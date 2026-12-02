import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext.jsx';
import { useDocumentMeta } from '../hooks/useDocumentMeta.js';
import { assistantChat, assistantRequest } from '../utils/voiceAssistantClient.js';
import { requestPracticeCoach } from '../api.js';
import { practiceCoachCatalog } from '../utils/practiceCoachBridge.js';
import VoiceAssistantPlans from './VoiceAssistantPlans.jsx';
import PreReleaseBadge from './PreReleaseBadge.jsx';
import VoiceAssistantShare from './VoiceAssistantShare.jsx';
import VoiceAssistantCapture from './VoiceAssistantCapture.jsx';
import { EXERCISES, SKILLS, localDay, measuredEvidence } from './VoiceAssistantSkills.js';

const btn = 'rounded-lg border bg-white px-3 py-2 text-sm hover:border-violet-400 disabled:opacity-50';
const panel = 'space-y-3 rounded-xl border border-gray-200 bg-white p-5';
const allowedWrites = ['events.record','plan.create','plan.update','plan.delete'];
const uid = () => crypto.randomUUID();
const dayFormatter = new Intl.DateTimeFormat().resolvedOptions().timeZone;
const getCatalog = async owner => practiceCoachCatalog(await requestPracticeCoach({mode:'practice_coach_catalog'},owner));
const diagnostic = error => error?.message || '请求失败，请再试一次。';

function restoreTab(owner) {
  try {
    const value=JSON.parse(sessionStorage.getItem('vfs-assistant:tab:v1:'+owner) || '{}');
    return value?.version===1 ? value : {};
  }catch {return {};}
}

function stripAudio(row) {
  const {blob, ...record} = row; return {...record, hasRecording: Boolean(blob || row.hasRecording)};
}
function eventMetrics(analysis) {
  const {summary,quality,durationSec}=analysis;
  return {f0MedianHz:summary.medianF0Hz, f0P10Hz:summary.p10F0Hz ?? null, f0P90Hz:summary.p90F0Hz ?? null,
    relativeLevelDb:summary.rmsDbfs,coverage:quality.voicedCoverage,longestVoicedSec:summary.longestVoicedSec,durationSeconds:durationSec};
}
function manifest(rows) {
  return rows.map(r=>({
    id:r.id,itemId:r.itemId,materialId:r.materialId,status:r.status,recordingId:r.id,createdAt:r.createdAt,
    ...(r.analysis ? {algorithmVersion:r.analysis.algorithmVersion,usable:r.analysis.quality.usable,metrics:eventMetrics(r.analysis)}: {})
  }));
}
function safeSource(url) {
  if (typeof url !== 'string') return null;
  if (/^\/(?!\/)/.test(url)) return url;
  try { const u = new URL(url);return u.protocol==='https:'?u.href:null; } catch {return null;}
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
function SkillButtons({busy,onLaunch}) {
  return <fieldset className="min-w-0">
    <legend className="mb-2 font-semibold">练习功能<PreReleaseBadge /></legend>
    <div className="flex flex-wrap gap-2">{SKILLS.map(s=><button key={s.id} className={btn} disabled={busy} onClick={()=>onLaunch(s.id)}>{s.label}</button>)}</div>
  </fieldset>;
}

export function VoiceAssistantWorkspace({ownerId,request:customRequest,chat:customChat,loadCatalog=getCatalog}) {
  const request=useCallback((op,input)=>customRequest?customRequest(op,input):assistantRequest(op,input,ownerId),[customRequest,ownerId]);
  const chat=useCallback(input=>customChat?customChat(input):assistantChat(input,ownerId),[customChat,ownerId]);
  const [tab]=useState(()=>restoreTab(ownerId));
  const [conversation,setConversation]=useState(tab.conversation || []);
  const [history,setHistory]=useState(tab.history || []);
  const [draft,setDraft]=useState('');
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
  const [storageIssue,setStorageIssue]=useState(false);
  const [opening,setOpening]=useState(false);
  const [todayOpen,setTodayOpen]=useState(false);
  const [day,setDay]=useState(localDay);
  const [startId,setStartId]=useState(()=>tab.id || uid());
  const [confirmNew,setConfirmNew]=useState(false);
  const plans=useRef(null);
  const lock=useRef(false);
  const alive=useRef(true);
  const latestState=useRef(null);
  const audit=useRef(tab.audit || []);
  const attemptsRef=useRef(attempts);
  const retryTurn=useRef(null);
  const eventDrafts=useRef(new Map(tab.drafts || []));
  const previousDay=useRef(day);
  const allBusy=busy||subBusy||opening;
  const selected=catalog?.models.find(r=>r.id===model && r.available);
  function receiveState(next) {latestState.current=next;setState(next);}
  useEffect(()=>{
    try{
      sessionStorage.setItem('vfs-assistant:tab:v1:'+ownerId,JSON.stringify({version:1,id:startId,
        history,conversation,flow,view,attempts:attempts.map(stripAudio),audit:audit.current,drafts:[...eventDrafts.current]}));
      setStorageIssue(false);
    }catch {setStorageIssue(true);}
  },[ownerId,startId,history,conversation,flow,view,attempts,state,busy]);
  useEffect(()=>{
    alive.current=true;let current=true;
    async function open() {
      setOpening(true);
      const [data,models]=await Promise.allSettled([request('state.get',{}),loadCatalog(ownerId)]);
      if (!current) return;
      if (data.status==='fulfilled') {latestState.current=data.value;setState(data.value);}
      if (models.status==='fulfilled' && models.value) {
        const c=models.value;setCatalog(c);setModel(c.models.find(r=>r.id===c.defaultModelId&&r.available)?.id || c.models.find(r=>r.available)?.id || '');
      }
      if(data.status==='rejected' || models.status==='rejected')setError('有些账户数据未能载入。点「重新读取」可重试。');
      setOpening(false);
    }
    void open(); const tick=()=>setDay(localDay());const timer=setInterval(tick,60000);
    document.addEventListener('visibilitychange',tick);
    return ()=>{current=false;alive.current=false;clearInterval(timer);document.removeEventListener('visibilitychange',tick);};
  },[ownerId,request,loadCatalog]);
  function note(content) {setConversation(v=>[...v,{id:uid(),role:'notice',content}]);}
  function log(name,data) {audit.current.push({at:new Date().toISOString(),name,data});}
  async function call(op,payload) {
    try {const result=await request(op,payload);log(op,{input:payload,result});return result;}
    catch(e){log(op,{input:payload,error:diagnostic(e)});throw e;}
  }
  async function loadWorkspace() {
    if (lock.current) return;lock.current=true;setBusy(true);
    try {setError('');const data=await call('state.get',{});receiveState(data);
      const c=await loadCatalog(ownerId);if(c){setCatalog(c);setModel(v=>c.models.find(r=>r.id===v && r.available)?.id || c.models.find(r=>r.available)?.id || '');}
    }catch(e){setError(diagnostic(e));}finally{lock.current=false;if(alive.current)setBusy(false);}
  }
  function startFlow(skill,exercise,session,item) {
    setSubBusy(false);setView('capture');const id=item?.id || uid();
    setFlow({skill,exercise,sessionId:session?.id || uid(),itemId:id,planId:session?.planId,linked:!!session,
      date:session?.date || localDay(),eventRequestId:uid()});
    log('skill.start',{skill,exerciseId:exercise?.id,sessionId:session?.id,itemId:id});setError('');
  }
  function launch(skill,cardId) {
    if(allBusy) return;
    const card=EXERCISES.find(e=>e.id===cardId) || EXERCISES[0];
    if (skill==='interactive_test' || skill==='sentence_analysis' || skill==='interactive_practice') {
      startFlow(skill,skill==='interactive_practice' ? card : null);return;
    }
    if (skill==='exercise_recommendation'){setFlow(null);setView('cards');return;}
    if (skill==='plan_management' || skill==='today_practice'){
      setFlow(null);setView('plans');if(skill==='today_practice')setTodayOpen(true);
    }
  }
  useEffect(()=>{
    if(view==='plans' && todayOpen && state && plans.current) {
      setTodayOpen(false);void plans.current.startToday();
    }
  },[todayOpen,view,state]);
  useEffect(()=>{
    if(previousDay.current!==day){previousDay.current=day;setTodayOpen(false);}
  },[day]);

  async function send(message,observations) {
    const content=message.trim();
    if(!content || lock.current) return;
    if(!selected){setError('请先选择已启用的教练模型。');return;}
    const key=JSON.stringify([model,selected.multiplier,content,observations,history]);
    if(retryTurn.current?.key!==key)retryTurn.current={key,id:uid()};
    const requestId=retryTurn.current.id;
    lock.current=true;setBusy(true);setError('');
    try {
      const payload={message:content,modelId:model,expectedPoints:selected.multiplier,timezone:dayFormatter,localDate:localDay(),
        sessionId:flow?.sessionId || startId,requestId,history:history.slice(-12),...(observations?{observations}: {})};
      log('assistant.chat.request',payload);
      const response=await chat(payload);
      if(response.success===false || typeof response.reply!=='string')throw Error(response.error || '模型没有返回有效回复。');
      if(!alive.current)return;
      const user={id:uid(),role:'user',content},answer={id:uid(),role:'assistant',content:response.reply,
        model:response.model || model,actions:response.actions || [],citations:response.citations || [],toolActivity:response.toolActivity || []};
      log('assistant.chat.result',{requestId,result:response});
      setConversation(v=>[...v,user,answer]);setHistory(v=>[...v,{role:'user',content},{role:'assistant',content:response.reply}]);
      if(response.quota)setCatalog(c=>({...c,quota:response.quota}));
      setDraft('');retryTurn.current=null;
    }catch(e){log('assistant.chat.error',{requestId,error:diagnostic(e)});if(alive.current)setError(diagnostic(e));}
    finally{lock.current=false;if(alive.current)setBusy(false);}
  }
  function updateAttempt(row) {
    const existing=attemptsRef.current;const i=existing.findIndex(r=>r.id===row.id);
    const next=i<0?[...existing,row]:existing.map((r,j)=>i===j?row:r);attemptsRef.current=next;setAttempts(next);
    log('audio.'+row.status,stripAudio(row));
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
  async function finish({flow:f,rows,effort,preference,interrupted}) {
    if(lock.current)return;lock.current=true;setBusy(true);
    try {
      const key=f.sessionId+':'+f.itemId+(interrupted?':paused':'');
      const existing=eventDrafts.current.get(key);
      const good=rows.filter(r=>r.analysis?.quality.usable);
      const a=good.at(-1)?.analysis, isPractice=f.skill==='interactive_practice';
      const roundList=manifest(rows);
      const details={
        notes:interrupted?'用户提前结束，本次费力度：'+effort:
          (f.skill==='interactive_test'?'持续元音与固定朗读':isPractice?f.exercise.title:'指定句朗读')+'；完成 '+good.length+' 次有效采集。',
        ...(isPractice?{practiceContent:f.exercise.title,exerciseId:f.exercise.id}:{}),
        ...(a?{materialId:a.materialId,algorithmVersion:a.algorithmVersion,
          durationSeconds:a.durationSec,coverage:a.quality.voicedCoverage,
          metrics:eventMetrics(a)}:{}),
        effort,preference,rounds:roundList
      };
      const payload=existing?.payload || {type:isPractice?'self_practice':'self_test',date:f.date || localDay(),details,requestId:f.eventRequestId || uid(),
        ...(f.linked && !interrupted?{link:{sessionId:f.sessionId,itemId:f.itemId,...(f.planId?{planId:f.planId}:{})}}:{})};
      eventDrafts.current.set(key,{payload});
      const receipt=await call('events.record',payload);
      if(f.linked && !interrupted) {
        const current=await call('state.get',{});const sess=current.session;
        if(sess?.id===f.sessionId && !sess.completedItemIds.includes(f.itemId)){
          const completed=[...sess.completedItemIds,f.itemId];const next=sess.items.find(it=>!completed.includes(it.id));
          const merged=new Map([...(sess.rounds || []),...roundList].map(r=>[r.id,r]));
          const revised={...sess,completedItemIds:completed,rounds:[...merged.values()]};
          if(next)revised.activeItemId=next.id;else delete revised.activeItemId;
          try {receiveState(await call('session.save',{expectedRevision:current.revision,session:revised}));}
          catch {receiveState(current);note('事件已保存，计划进度将在打开「今天的练习」时按事件核对。');}
        }else receiveState(current);
      }
      note('已保存本次'+(isPractice?'练习':'测试')+'事件。记录编号 '+receipt.eventId);
      if(f.linked && interrupted)note('这项练习已暂停，可以在「今天的练习」里继续。');
      setFlow(null);setView(f.linked?'plans':'');
    }finally {lock.current=false;if(alive.current)setBusy(false);}
  }
  function newConversation(){
    if(allBusy)return;
    attemptsRef.current=[];audit.current=[];eventDrafts.current=new Map();retryTurn.current=null;
    setStartId(uid());setAttempts([]);setHistory([]);setConversation([]);setFlow(null);setView('');
    setDraft('');setError('');setTodayOpen(false);setConfirmNew(false);
  }
  function makeSnapshot(){
    return {schemaVersion:1,sessionId:startId,recordedAt:new Date().toISOString(),localDate:day,timezone:dayFormatter,
      conversation,toolCalls:audit.current.map(x=>({...x})),workspace:latestState.current,activeSkill:flow,
      recordings:attemptsRef.current.map(stripAudio),modelId:model,skillVersion:'voice-assistant-v1'};
  }
  const visitedSessions=new Set(audit.current.filter(entry=>entry.name==='skill.start').map(entry=>entry.data.sessionId));
  const sessionRounds=visitedSessions.has(state?.session?.id) ? state?.session?.rounds || [] : [];
  const missingAudio=sessionRounds.some(r=>r.recordingId && !attempts.some(a=>a.id===r.recordingId && a.blob)) ||
    attempts.some(a=>a.hasRecording && !a.blob);
  const missingContext=sessionRounds.some(r=>!attempts.some(a=>a.id===(r.recordingId || r.id)));
  return <main className="mx-auto max-w-4xl space-y-5 px-2 py-3">
    <header>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center">
          <h1 className="text-3xl font-bold text-gray-900">交互式练声助手</h1>
          <PreReleaseBadge />
        </div>
        <a className="rounded text-sm font-medium text-violet-700 underline focus-visible:outline focus-visible:outline-2" href="#assistant-feedback">反馈使用体验</a>
      </div>
      <p className="mt-1 text-gray-600">从上一项继续，或选一句想练好的话。</p>
    </header>
    <section className={panel} aria-label="练声助手对话">
      <div className="flex flex-wrap gap-2 justify-between items-center"><h2 className="text-xl font-semibold">对话</h2>
        <div className="flex gap-2"><button className={btn} disabled={allBusy} onClick={loadWorkspace}>重新读取</button>
        <button className={btn} disabled={allBusy} onClick={()=>setConfirmNew(true)}>新对话</button></div></div>
      {confirmNew && <div className="rounded border border-amber-200 p-3"><p>开始新对话会清除本标签页的谈话和临时录音。已保存的练习事件和计划仍可从账户里查看。</p>
        <button className={btn} disabled={allBusy} onClick={newConversation}>开始新对话</button> <button className={btn} onClick={()=>setConfirmNew(false)}>保留本轮</button></div>}
      <div role="log" aria-live="polite" className="space-y-3">
        {conversation.map(m=><article key={m.id} className={m.role==='user'?'rounded-lg bg-violet-50 p-3':'rounded-lg bg-gray-50 p-3'}>
          <strong className="text-sm">{m.role==='user'?'你':m.role==='assistant'?'练声助手 · '+m.model:'练习记录'}</strong>
          <p className="whitespace-pre-wrap">{m.content}</p>
          {m.citations?.length>0 && <ul className="mt-2 text-sm">{m.citations.map((s,i)=><li key={i}>{safeSource(s.url)?<a className="text-violet-700 underline" href={safeSource(s.url)} target="_blank" rel="noreferrer">{s.title}</a>:s.title}</li>)}</ul>}
          {m.actions?.map((action,i)=>action.type==='skill' && SKILLS.some(s=>s.id===action.skill)
            ? <button className={btn} key={i} disabled={allBusy} onClick={()=>launch(action.skill,action.cardId)}>{action.label || '开始'}</button>
            : action.type==='proposal' ? <Proposal key={i} action={action} disabled={allBusy} proposalId={m.id} receipt={m.submitted} onApply={apply}
              onSaved={()=>setConversation(v=>v.map(row=>row.id===m.id?{...row,submitted:true}:row))}/> : null)}
        </article>)}
      </div>
      <p className="text-sm text-gray-600">发送后，所选模型会收到本轮消息，以及为回答问题所查询的本人记录或测量摘要。录音上传由你另行选择。</p>
      <form className="space-y-2" onSubmit={e=>{e.preventDefault();void send(draft);}}>
        <label className="block text-sm font-medium">给练声助手发消息
          <textarea className="mt-1 block w-full rounded-lg border p-3" rows="2" maxLength="2000" value={draft}
            placeholder="例如：根据我最近几次朗读，今天应该从哪张卡开始？" onChange={e=>setDraft(e.target.value)}/></label>
        <div className="flex flex-wrap gap-3 items-center">
          <label>模型 <select className="rounded border p-1" value={model} disabled={allBusy} onChange={e=>setModel(e.target.value)}>
            {!model && <option value="">暂无可用模型</option>}
            {catalog?.models.map(m=><option key={m.id} disabled={!m.available} value={m.id}>{m.label} · {m.multiplier} 点</option>)}
          </select></label>
          <button className="btn-primary" disabled={allBusy||!selected||!draft.trim()}>发送</button>
          {catalog?.quota && <span className="text-sm">可用 {catalog.quota.remaining} / {catalog.quota.limit} 点</span>}</div>
      </form>
      {busy && <p role="status">正在处理…</p>}{error && <p role="alert" className="text-red-700">{error}</p>}
      <SkillButtons busy={allBusy} onLaunch={launch}/>
    </section>
    {view==='cards' && <section className={panel}><h2 className="text-xl font-semibold">选一项开始练习</h2>
      <p>根据最近练习和自己的目标，为下一轮选一个动作。</p>
      <button className="btn-primary" disabled={allBusy||!selected} onClick={()=>{
        const a=attempts.filter(r=>r.analysis?.quality.usable).at(-1)?.analysis;
        const evidence=a ? {materialId:a.materialId,algorithmVersion:a.algorithmVersion,current:measuredEvidence(a)} : undefined;
        void send('请结合我最近的练习，推荐一张下一轮可尝试的练习卡，说明依据与回听方法。',evidence);
      }}>{attempts.some(r=>r.analysis?.quality.usable)?'发送最近一轮实测，请模型推荐卡片':'根据近期练习，请模型推荐卡片'}</button>
      {EXERCISES.map(card=><button key={card.id} className={btn} disabled={allBusy} onClick={()=>launch('interactive_practice',card.id)}>{card.title}</button>)}
      <Link to="/practice-coach" className="block text-violet-700 underline">进入 A/B 练声室，试听同字或单独授权 Gemini 听评<PreReleaseBadge /></Link></section>}
    {view==='plans' && <VoiceAssistantPlans ref={plans} state={state} day={day} request={call} exercises={EXERCISES}
      busy={busy||opening} onBusyChange={setSubBusy} onStateChange={receiveState} onError={setError}
      onStart={({session,item})=>{const ex=EXERCISES.find(e=>e.id===item.exerciseId);if(ex)startFlow('interactive_practice',ex,session,item);
        else setError('当前版本无法打开该计划项目。请在计划编辑器中选择支持的练习卡。');}}/>}
    {view==='capture' && flow && <VoiceAssistantCapture key={flow.itemId} flow={flow} attempts={attempts} busy={allBusy}
      onAttempt={updateAttempt} onAskWord={message=>send(message)} onClose={()=>{setView('');setFlow(null);}} onCommit={finish}
      onAsk={(obs,self)=>send('材料 '+obs.materialId+'。我标记的费力度是 '+self.effort+'，回听偏好是 '+self.preference+'。请根据这轮实测给出一个具体调整和回听方法。',obs)}/>}
    {storageIssue && <p role="alert">浏览器暂时无法保存本标签页的上下文。请在关闭前完成本次反馈。</p>}
    <div id="assistant-feedback" tabIndex={-1} className="scroll-mt-24">
      <VoiceAssistantShare key={startId} request={request} sessionId={startId} attempts={attempts}
        missingAudio={missingAudio} contextComplete={!missingContext} makeSnapshot={makeSnapshot} busy={allBusy} onBusyChange={setSubBusy}/>
    </div>
  </main>;
}

export default function VoiceAssistant() {
  useDocumentMeta({title:'交互式练声助手',description:'对话、测试、练习计划和按句回听。'});
  const {user}=useAuth();const owner=user?.userId || user?.attributes?.sub;
  return owner?<VoiceAssistantWorkspace key={owner} ownerId={owner}/>:<p>请登录后打开练声助手。</p>;
}
