import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateTurn } from '../../../lambda-functions/gemini-proxy/voiceAssistant.mjs';
import { measuredEvidence } from '../../../src/components/VoiceAssistantSkills.js';
import { VoiceAssistantWorkspace } from '../../../src/components/VoiceAssistant.jsx';

vi.mock('../../../src/components/Recorder.jsx',()=>({
  default:({onRecordingComplete})=><button onClick={()=>onRecordingComplete({size:32,type:'audio/wav',arrayBuffer:async()=>new ArrayBuffer(16)})}>录制测试音</button>
}));
vi.mock('../../../src/utils/audioContextManager.js',()=>({
  createTemporaryAudioContext:()=>({context:{decodeAudioData:async()=>({length:4000,numberOfChannels:1,sampleRate:8000,duration:0.5,getChannelData:()=>new Float32Array(4000)})},close:async()=>{}})
}));
vi.mock('../../../src/utils/voiceAssistantAcoustics.js',()=>({
  VOICE_MATERIALS:['a','i','u','wuxi','map'].map(id=>({id,text:id==='wuxi'?'他去无锡市，我到黑龙江':id,kind:id==='wuxi'?'sentence':'vowel',syllables:[]})),
  analyzeVoiceSample:(_samples,_rate,materialId)=>({algorithmVersion:'test-1',materialId,durationSec:0.5,quality:{flags:[],usable:true,voicedCoverage:0.9},summary:{medianF0Hz:202,rmsDbfs:-12,longestVoicedSec:0.41},syllables:[],alignment:{status:'unavailable',reason:'仅分析整段'}})
}));
function setup({ remaining = 8, attachmentCatalog } = {}) {
  const db={revision:1,plans:[],session:null};
  const request=vi.fn(async op=>op==='events.record'?{eventId:'saved-event-1'}:op==='feedback.list'?{items:[]}:db);
  const chat=vi.fn(async()=>({success:true,model:'test-model',reply:'请核对医院检查日期。',actions:[{
    type:'proposal',operation:'events.record',label:'记录本次检查',input:{type:'hospital_test',date:'2026-12-01',details:{notes:'复诊'}}
  }],citations:[{id:'doc:1',title:'练习说明',url:'/docs?doc=说明'}]}));
  const loadCatalog=vi.fn(async()=>attachmentCatalog || ({defaultModelId:'test',models:[{id:'test',label:'开发模型',available:true,multiplier:2}],quota:{remaining,limit:10}}));
  render(<MemoryRouter><VoiceAssistantWorkspace ownerId="tester" request={request} chat={chat} loadCatalog={loadCatalog}/></MemoryRouter>);
  return {request,chat,loadCatalog};
}
beforeEach(()=>{
  sessionStorage.clear();vi.stubGlobal('URL',Object.assign(class extends URL {},{createObjectURL:()=> 'blob:local-test',revokeObjectURL:()=>{}}));
});
afterEach(()=>{cleanup();vi.unstubAllGlobals();});

describe('VoiceAssistantWorkspace',()=>{
  it('only sends selected files to an explicitly compatible model, excluding bytes and names from the saved thread', async () => {
    const attachmentCatalog = { attachmentEndpoint: 'https://example.ab1.lambda-web.us-east-1.on.aws/attachments',
      defaultModelId:'test', quota:{remaining:8,limit:10}, models:[
        {id:'test',label:'Haiku',provider:'anthropic',multiplier:1,available:true,attachmentTypes:['image','document']},
        {id:'gemini',label:'Gemini',provider:'gemini',multiplier:4,available:true,attachmentTypes:['image','document','audio']}] };
    const {chat}=setup({attachmentCatalog});
    const file=new File(['private-audio-fixture'], 'private-clip.wav', {type:'audio/wav'});
    fireEvent.change(await screen.findByLabelText('选择聊天附件'), {target:{files:[file]}});
    expect(screen.getByRole('button',{name:'发送',exact:true})).toBeDisabled();
    fireEvent.click(screen.getByRole('button',{name:'切换到 Gemini · 4 点'}));
    expect(chat).not.toHaveBeenCalled();
    chat.mockResolvedValueOnce({success:true,reply:'第一轮完成',trace:{context:{attachments:['private-audio-fixture']}}});
    fireEvent.click(screen.getByRole('button',{name:'发送',exact:true}));
    await screen.findByText('第一轮完成');
    const [payload,options]=chat.mock.calls[0];
    expect(payload).toMatchObject({modelId:'gemini',expectedPoints:4});
    expect(payload.attachments).toBeUndefined();
    expect(options.attachments).toEqual([file]);
    expect(screen.queryByLabelText('移除附件「private-clip.wav」')).toBeNull();
    const saved=JSON.stringify(sessionStorage);
    expect(saved).toContain('第一轮完成');
    expect(saved).not.toMatch(/private-(audio-fixture|clip)/);
    fireEvent.change(screen.getByRole('textbox',{name:'给练声助手发消息'}), {target:{value:'再聊一句'}});
    fireEvent.click(screen.getByRole('button',{name:'发送',exact:true}));
    await waitFor(()=>expect(chat).toHaveBeenCalledTimes(2));
    expect(chat.mock.calls[1][1].attachments).toBeUndefined();
    expect(JSON.stringify(chat.mock.calls[1][0])).not.toMatch(/private-(audio-fixture|clip)/);
  });

  it('keeps the selected file for a failed turn, reuses its billing ID on retry, and clears it when switching threads', async () => {
    const attachmentCatalog = { attachmentEndpoint: 'https://example.ab1.lambda-web.us-east-1.on.aws/attachments',
      defaultModelId:'test', models:[{id:'test',label:'开发模型',multiplier:1,available:true,attachmentTypes:['document']}] };
    const {chat}=setup({attachmentCatalog});
    const file=new File(['memo'], 'note.txt', {type:'text/plain'});
    const pick=await screen.findByLabelText('选择聊天附件');
    fireEvent.change(pick,{target:{files:[file]}});
    chat.mockRejectedValueOnce(new Error('网络中断'));
    fireEvent.click(screen.getByRole('button',{name:'发送',exact:true}));
    await screen.findByText('网络中断');
    expect(screen.getByRole('button',{name:'移除附件「note.txt」'})).toBeVisible();
    fireEvent.click(screen.getByRole('button',{name:'发送',exact:true}));
    await screen.findByText('请核对医院检查日期。');
    expect(chat.mock.calls[0][0].requestId).toBe(chat.mock.calls[1][0].requestId);
    fireEvent.change(pick,{target:{files:[file]}});
    fireEvent.click(screen.getByRole('button',{name:'新对话',exact:true}));
    await waitFor(()=>expect(screen.queryByRole('button',{name:'移除附件「note.txt」'})).toBeNull());
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it('matches an enabled model, renders real citations and records only after reviewing a proposal',async()=>{
    const {request,chat}=setup();
    await waitFor(()=>expect(screen.getByRole('button',{name:'模型',exact:true})).toHaveTextContent('开发模型'));
    expect(screen.queryByRole('region',{name:'产品反馈'})).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button',{name:'我的反馈',exact:true}));
    const feedback=await screen.findByRole('dialog',{name:'我的反馈'});
    expect(feedback).toBeVisible();
    fireEvent.click(within(feedback).getByRole('button',{name:'关闭反馈窗口'}));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('group',{name:/练习功能/})).toHaveTextContent('Pre-Release');
    fireEvent.change(screen.getByRole('textbox',{name:'给练声助手发消息'}),{target:{value:'帮我记录医院复诊'}});
    fireEvent.click(screen.getByRole('button',{name:'发送',exact:true}));
    await screen.findByText('请核对医院检查日期。');
    expect(chat).toHaveBeenCalledWith(expect.objectContaining({message:'帮我记录医院复诊',modelId:'test',expectedPoints:2}),
      expect.objectContaining({onProgress:expect.any(Function)}));
    // 用正式服务的校验器验证页面实际发送的请求，避免本机会话字段进入线上协议。
    expect(validateTurn({ ...chat.mock.calls[0][0], mode:'voice_assistant' }).message).toBe('帮我记录医院复诊');
    const citation=new URL(screen.getByRole('link',{name:'练习说明'}).href);
    expect(citation.origin).toBe(window.location.origin);
    expect(citation.pathname).toBe('/docs');
    expect(citation.searchParams.get('doc')).toBe('说明');
    expect(request.mock.calls.filter(([op])=>op==='events.record')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button',{name:'确认保存'}));
    await screen.findByText(/记录编号 saved-event-1/);
    expect(request.mock.calls.filter(([op])=>op==='events.record')).toHaveLength(1);
    expect(screen.getByRole('button',{name:'已提交'})).toBeDisabled();
  });
  it('只在请求进行中显示工具步骤，完成后隐藏进度及回复内的步骤', async () => {
    const { chat } = setup();
    let finishChat;
    chat.mockImplementationOnce((_payload, { onProgress }) => {
      onProgress(['analyze', 'query_events']);
      return new Promise(resolve => { finishChat = resolve; });
    });
    await waitFor(() => expect(screen.getByRole('button', { name:'模型', exact:true })).toHaveTextContent('开发模型'));
    fireEvent.change(screen.getByRole('textbox', { name:'给练声助手发消息' }), { target:{ value:'查最近的记录' } });
    fireEvent.click(screen.getByRole('button', { name:'发送', exact:true }));
    await screen.findByText('查看处理步骤');
    expect(screen.getByText('正在查询你的练习和测试记录')).toHaveAttribute('role', 'status');

    await act(async () => {
      finishChat({ success:true, reply:'已查到记录。', toolActivity:[{ name:'query_events' }] });
    });
    expect(screen.getByText('已查到记录。')).toBeVisible();
    expect(screen.queryByText('查看处理步骤')).not.toBeInTheDocument();
    expect(screen.queryByText('本轮处理步骤')).not.toBeInTheDocument();
  });

  it('opens feedback on a specific reply and keeps both turns in the model history',async()=>{
    const {chat}=setup();
    await waitFor(()=>expect(screen.getByRole('button',{name:'模型',exact:true})).toHaveTextContent('开发模型'));
    const input=screen.getByRole('textbox',{name:'给练声助手发消息'});
    const send=screen.getByRole('button',{name:'发送',exact:true});
    const log=screen.getByRole('log');
    for(const [question,reply] of [['先练哪一句？','先读你昨天录的那一句。'],['这次轻松多了。','好，换一句试试。']]){
      const coveredMessages=chat.mock.calls.length===0 ? 0 : 2;
      chat.mockResolvedValueOnce({success:true,reply,model:'开发模型',contextUsage:{coveredMessages}});
      fireEvent.change(input,{target:{value:question}});
      fireEvent.click(send);
      await within(log).findByText(reply);
    }
    expect(chat.mock.calls[1][0].history).toEqual([
      {role:'user',content:'先练哪一句？'},{role:'assistant',content:'先读你昨天录的那一句。'}
    ]);
    const replies=within(log).getAllByRole('article',{name:'助手回复'});
    expect(replies).toHaveLength(2);
    expect(within(replies[0]).queryByText(/已用历史摘要/)).not.toBeInTheDocument();
    expect(within(replies[1]).getByText('已用历史摘要 · 2 条消息')).toBeVisible();
    for(const reply of replies)expect(within(reply).getByRole('button',{name:'反馈这条回复'})).toBeEnabled();
    fireEvent.click(within(replies[0]).getByRole('button',{name:'反馈这条回复'}));
    const dialog=await screen.findByRole('dialog',{name:'反馈这条回复'});
    for(const label of ['太好了','还可以','不太行/出错了'])
      expect(within(dialog).getByRole('radio',{name:label,exact:true})).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button',{name:'关闭反馈窗口'}));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
  it('removes an undone turn from the next request and stops at the compacted prefix', async()=>{
    const {chat,request}=setup();
    await waitFor(()=>expect(screen.getByRole('button',{name:'模型',exact:true})).toHaveTextContent('开发模型'));
    const input=screen.getByRole('textbox',{name:'给练声助手发消息'});
    const send=screen.getByRole('button',{name:'发送',exact:true});
    const checkpoint={version:1,coveredMessages:2,summary:'昨天选了一句。'};
    for(const [question,reply,compacted] of [['第一句','原先的回答',null],['换一句','要撤回的回答',checkpoint]]){
      chat.mockResolvedValueOnce({success:true,reply,model:'开发模型',checkpoint:compacted});
      fireEvent.change(input,{target:{value:question}});
      fireEvent.click(send);
      await screen.findByText(reply);
    }
    fireEvent.click(screen.getByRole('button',{name:'回滚上一轮',exact:true}));
    const dialog=await screen.findByRole('dialog',{name:'回滚上一轮'});
    fireEvent.click(within(dialog).getByRole('button',{name:'确认回滚'}));
    await waitFor(()=>expect(input).toHaveValue('换一句'));
    expect(screen.queryByText('要撤回的回答')).not.toBeInTheDocument();
    const blocked=screen.queryByRole('button',{name:'回滚上一轮',exact:true});
    if(blocked)expect(blocked).toBeDisabled();
    chat.mockResolvedValueOnce({success:true,reply:'新回答'});
    fireEvent.change(input,{target:{value:'改一下问题'}});
    fireEvent.click(send);
    await screen.findByText('新回答');
    expect(chat.mock.calls.at(-1)[0]).toMatchObject({message:'改一下问题',history:[],checkpoint});
    expect(request.mock.calls.map(([op])=>op)).not.toContain('events.record');
  });

  it('restores the question actually sent from a recording card and lets the user edit and resend it', async () => {
    const { chat } = setup();
    await waitFor(() => expect(screen.getByRole('button', { name:'模型', exact:true })).toHaveTextContent('开发模型'));
    const composer = screen.getByRole('textbox', { name:'给练声助手发消息' });
    fireEvent.change(composer, { target:{ value:'另外想问的问题' } });
    fireEvent.click(screen.getByRole('button', { name:'交互式嗓音测试', exact:true }));
    fireEvent.click(await screen.findByRole('button', { name:'录制测试音' }));
    fireEvent.click(await screen.findByRole('button', { name:'发送本轮实测，请模型给建议' }));
    await screen.findByText('请核对医院检查日期。');
    const question = chat.mock.calls[0][0].message;
    expect(question).toContain('现在能试的小练习');
    fireEvent.click(screen.getByRole('button', { name:'回滚上一轮' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name:'回滚上一轮' })).getByRole('button', { name:'确认回滚' }));
    expect(composer).toHaveValue(question);
    const revised = question + '先说第一步。';
    fireEvent.change(composer, { target:{ value:revised } });
    fireEvent.click(screen.getByRole('button', { name:'发送', exact:true }));
    await screen.findByText('请核对医院检查日期。');
    expect(chat.mock.calls[1][0]).toMatchObject({ message:revised, history:[] });
  });

  it('shares the detected pitch only for a usable partial sample, without comparable percentiles',()=>{
    const sample={quality:{usable:true,pitchComparable:false,voicedCoverage:0.45},
      summary:{medianF0Hz:270,p10F0Hz:145,p90F0Hz:305,rmsDbfs:-23.8,voicedSec:0.512}};
    expect(measuredEvidence(sample)).toEqual({
      detectedMedianF0Hz:270,voicedCoverage:0.45,rmsDbfs:-23.8,voicedSec:0.512,
    });
    sample.quality.usable=false;
    expect(measuredEvidence(sample)).not.toHaveProperty('detectedMedianF0Hz');
  });

  it('requests a recommendation once from the menu, preserving the unfinished message until the selected card appears', async () => {
    const { chat, request } = setup();
    await waitFor(() => expect(screen.getByRole('button', { name:'模型', exact:true })).toHaveTextContent('开发模型'));
    const menu = screen.getByRole('button', { name:'推荐练习卡', exact:true });
    const draft = screen.getByRole('textbox', { name:'给练声助手发消息' });
    fireEvent.change(draft, { target:{ value:'还想问问昨天那一遍' } });
    let resolveTurn;
    chat.mockImplementationOnce(() => new Promise(resolve => { resolveTurn = resolve; }));
    fireEvent.click(menu);
    await waitFor(() => expect(chat).toHaveBeenCalledTimes(1));
    const input = chat.mock.calls[0][0];
    expect(validateTurn({ ...input, mode:'voice_assistant' }).intent).toBe('exercise_recommendation');
    expect(input.observations).toBeUndefined();
    const log = screen.getByRole('log');
    expect(log.querySelector('.vc-user')).toBeNull();
    expect(within(log).queryByText('选一项开始练习')).not.toBeInTheDocument();

    const reply = '最近有一次可回听的朗读记录。先自然说「衣」，再回听你喜欢的音色。';
    await act(async () => {
      resolveTurn({ success:true, model:'开发模型', reply, actions:[
        { type:'skill', skill:'interactive_practice', cardId:'resonance', label:'轻哼与元音共鸣' },
      ] });
    });
    const answer = within(log).getByRole('article', { name:'助手回复' });
    expect(within(answer).getByText(reply)).toBeVisible();
    expect(within(answer).getByRole('heading', { name:'轻哼与元音共鸣' })).toBeVisible();
    expect(within(log).getAllByRole('region', { name:'本轮声音任务' })).toHaveLength(1);
    expect(log.querySelector('.vc-user')).toBeNull();
    expect(draft).toHaveValue('还想问问昨天那一遍');
    expect(chat).toHaveBeenCalledTimes(1);
    expect(request.mock.calls.map(([op]) => op)).not.toContain('events.record');
  });

  it('offers the recommendation flow directly at zero points without a manual library shortcut', async () => {
    const { chat } = setup({ remaining:0 });
    await waitFor(() => expect(screen.getByRole('button', { name:'模型', exact:true })).toHaveTextContent('开发模型'));
    expect(screen.queryByRole('button', { name:'自行选练习', exact:true })).not.toBeInTheDocument();
    const log = screen.getByRole('log');
    chat.mockResolvedValueOnce({ success:true, model:'练习引导', reply:'先用日常音量读一句。', actions:[
      { type:'skill', skill:'sentence_analysis', forRecommendation:true, label:'一句话嗓音分析' },
    ] });
    fireEvent.click(screen.getByRole('button', { name:'推荐练习卡', exact:true }));
    await within(log).findByRole('heading', { name:'一句话嗓音分析' });
    expect(chat).toHaveBeenCalledTimes(1);
    expect(chat.mock.calls[0][0]).toMatchObject({ intent:'exercise_recommendation' });
    expect(within(log).queryByRole('article', { name:'你的消息' })).not.toBeInTheDocument();
  });

  it('retains the draft and retries a failed lookup without opening a baseline from missing results', async () => {
    const { chat } = setup();
    await waitFor(() => expect(screen.getByRole('button', { name:'模型', exact:true })).toHaveTextContent('开发模型'));
    const input = screen.getByRole('textbox', { name:'给练声助手发消息' });
    fireEvent.change(input, { target:{ value:'等一下还要问' } });
    chat.mockRejectedValueOnce(new Error('近期测量暂时读取失败'));
    fireEvent.click(screen.getByRole('button', { name:'推荐练习卡', exact:true }));
    await screen.findByText(/近期测量暂时读取失败/);
    const log = screen.getByRole('log');
    expect(within(log).queryByRole('region', { name:'本轮声音任务' })).not.toBeInTheDocument();
    expect(within(log).queryByRole('article', { name:'你的消息' })).not.toBeInTheDocument();
    expect(input).toHaveValue('等一下还要问');
    chat.mockResolvedValueOnce({ success:true, model:'开发模型', reply:'从已保存的朗读开始试一次。', actions:[
      { type:'skill', skill:'interactive_practice', cardId:'resonance', label:'轻哼与元音共鸣' },
    ] });
    let retry = screen.queryByRole('button', { name:'推荐练习卡', exact:true });
    if (!retry) {
      fireEvent.click(screen.getByRole('button', { name:'练习功能', exact:true }));
      retry = screen.getByRole('button', { name:'推荐练习卡', exact:true });
    }
    fireEvent.click(retry);
    await within(log).findByRole('heading', { name:'轻哼与元音共鸣' });
    expect(chat).toHaveBeenCalledTimes(2);
    expect(input).toHaveValue('等一下还要问');
  });

  it('retries only the stored event when the assistant selected a next exercise but persistence was unconfirmed',async()=>{
    const {request,chat}=setup();
    await waitFor(()=>expect(screen.getByRole('button',{name:'模型',exact:true})).toHaveTextContent('开发模型'));
    const recordButton=()=>screen.getByRole('button',{name:'录制测试音'});
    chat.mockResolvedValueOnce({success:true,reply:'先读一句。',actions:[
      {type:'skill',skill:'sentence_analysis',forRecommendation:true,label:'一句话嗓音分析'}]});
    fireEvent.click(screen.getByRole('button',{name:'推荐练习卡',exact:true}));
    await screen.findByRole('heading',{name:'一句话嗓音分析'});fireEvent.click(recordButton());
    await screen.findByRole('heading',{name:'本轮实测'});
    chat.mockImplementationOnce(async payload=>({success:true,reply:'可以试试下一张。',actions:[
      {type:'skill',skill:'interactive_practice',cardId:'resonance',label:'轻哼与元音共鸣'}],
      practiceRecord:{status:'retry',requestId:payload.practiceRecord.input.requestId}}));
    fireEvent.click(screen.getByRole('button',{name:'用这次测量推荐'}));
    const retry=await screen.findByRole('button',{name:'重试保存记录'});
    expect(screen.getByRole('heading',{name:'一句话嗓音分析'})).toBeVisible();
    expect(screen.queryByText(/已保存本次测试事件/)).toBeNull();
    const posted=chat.mock.calls.at(-1)[0];
    expect(validateTurn({...posted,mode:'voice_assistant'}).practiceRecord.input.requestId).toBe(posted.practiceRecord.input.requestId);
    expect(JSON.stringify(posted.practiceRecord)).not.toMatch(/data:|blob|audio\//i);
    fireEvent.click(retry);
    await screen.findByText(/已保存本次测试事件/);
    expect(request.mock.calls.filter(([op])=>op==='events.record')).toEqual([['events.record',posted.practiceRecord.input]]);
    expect(screen.queryByRole('button',{name:'重试保存记录'})).toBeNull();
    expect(chat).toHaveBeenCalledTimes(2);
  });
  it('keeps the same recording available when the assistant asks for another take',async()=>{
    const {request,chat}=setup();
    await waitFor(()=>expect(screen.getByRole('button',{name:'模型',exact:true})).toHaveTextContent('开发模型'));
    const action={type:'skill',skill:'sentence_analysis',forRecommendation:true,label:'一句话嗓音分析'};
    chat.mockResolvedValueOnce({success:true,reply:'先试一句。',actions:[action]});
    fireEvent.click(screen.getByRole('button',{name:'推荐练习卡',exact:true}));
    fireEvent.click(await screen.findByRole('button',{name:'录制测试音'}));
    chat.mockResolvedValueOnce({success:true,reply:'请再试一遍。',actions:[action]});
    fireEvent.click(await screen.findByRole('button',{name:'用这次测量推荐'}));
    await screen.findByText('请再试一遍。');
    expect(screen.getByRole('heading',{name:'本轮实测'})).toBeVisible();
    expect(screen.queryByRole('button',{name:'结束并记录'})).toBeNull();
    expect(request.mock.calls.filter(([op])=>op==='events.record')).toHaveLength(0);
  });
  it('保留已点评的一句话供再录，对比偏好只随所选的两遍发送，同卡不会重复保存',async()=>{
    const {request,chat}=setup();
    await waitFor(()=>expect(screen.getByRole('button',{name:'模型',exact:true})).toHaveTextContent('开发模型'));
    fireEvent.click(screen.getByRole('button',{name:'分析一句话',exact:true}));
    const record=()=>fireEvent.click(screen.getByRole('button',{name:'录制测试音'}));
    const coach=()=>screen.getByRole('button',{name:'点评我的嗓音'});
    record();
    await screen.findByRole('heading',{name:'本轮实测'});
    expect(screen.queryByLabelText('两遍回听偏好')).toBeNull();
    fireEvent.change(screen.getByLabelText('这次想听'),{target:{value:'timbre'}});
    expect(screen.getByText(/点一个字回听元音|按秒数回听一个活动区段/)).toBeVisible();
    chat.mockImplementationOnce(async turn=>({success:true,reply:'回听句尾。',practiceRecord:{
      status:'saved',requestId:turn.practiceRecord.input.requestId,eventId:'standalone-test'}}));
    fireEvent.click(coach());
    await screen.findByText(/已保存本次测试事件/);
    expect(chat.mock.calls[0][0].message).toContain('点评我说这句话时的嗓音');
    expect(chat.mock.calls[0][0].message).toContain('共鸣与音色');
    expect(chat.mock.calls[0][0].message).not.toMatch(/下一遍|再录|再读/);
    expect(chat.mock.calls[0][0].observations).not.toHaveProperty('previous');
    expect(chat.mock.calls[0][0].observations).not.toHaveProperty('preference');
    expect(chat.mock.calls[0][0].observations).not.toHaveProperty('effort');
    record();
    const choice=await screen.findByLabelText('两遍回听偏好');
    expect(choice).toHaveValue('');
    fireEvent.change(choice,{target:{value:'current'}});
    chat.mockResolvedValueOnce({success:true,reply:'再听听这两遍的句尾。'});
    fireEvent.click(coach());
    await screen.findByText('再听听这两遍的句尾。');
    const compared=chat.mock.calls[1][0];
    expect(compared.observations).toMatchObject({preference:'current',previous:{rmsDbfs:-12},current:{rmsDbfs:-12}});
    expect(compared.message).toContain('更喜欢这一遍');
    expect(compared.message).toContain('对照已有的上一遍');
    expect(compared.practiceRecord).toBeUndefined();
    record();
    await waitFor(()=>expect(screen.getByLabelText('两遍回听偏好')).toHaveValue(''));
    expect(request.mock.calls.filter(([op])=>op==='events.record')).toHaveLength(0);
  });
  it('collects four materials and offers a private event only to the analyzing model',async()=>{
    const {request,chat}=setup();
    await waitFor(()=>expect(screen.getByRole('button',{name:'模型',exact:true})).toHaveTextContent('开发模型'));
    fireEvent.click(screen.getByRole('button',{name:'交互式嗓音测试',exact:true}));
    const transcript=screen.getByRole('log');
    await within(transcript).findByRole('region',{name:'本轮声音任务'});
    expect(within(transcript).queryByRole('article',{name:'你的消息'})).not.toBeInTheDocument();
    expect(within(transcript).queryByRole('article',{name:'助手回复'})).not.toBeInTheDocument();
    for(let step=0;step<4;step++){
      await screen.findByText('第 '+(step+1)+' / 4 项');
      fireEvent.click(screen.getByRole('button',{name:'录制测试音'}));
      await screen.findByRole('heading',{name:'本轮实测'});
      if(step<3)fireEvent.click(screen.getByRole('button',{name:'继续下一项'}));
    }
    expect(request.mock.calls.filter(([op])=>op==='events.record')).toHaveLength(0);
    chat.mockImplementationOnce(async turn=>({success:true,reply:'请回听句尾。',
      practiceRecord:{status:'saved',requestId:turn.practiceRecord.input.requestId,eventId:'completed-test'}}));
    fireEvent.click(screen.getByRole('button',{name:'发送本轮实测，请模型给建议'}));
    await screen.findByText(/已保存本次测试事件/);
    const sent = chat.mock.calls[0][0];
    const payload = validateTurn(sent).practiceRecord.input;
    expect(sent.message).toContain('他去无锡市，我到黑龙江');
    expect(JSON.stringify(sent)).not.toMatch(/unknown|unsure/);
    expect(payload.type).toBe('self_test');
    expect(payload.details.rounds.map(r=>r.materialId)).toEqual(['a','i','u','wuxi']);
    expect(payload.details.rounds.every(r=>r.usable && r.algorithmVersion==='test-1')).toBe(true);
    expect(JSON.stringify(payload)).not.toContain('audio/wav');
    expect(chat).toHaveBeenCalledOnce();
    expect(request.mock.calls.filter(([op])=>op==='events.record')).toHaveLength(0);
  });
});
