import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { lastVoiceTurn, restoreVoiceTurn } from '../../../src/utils/voiceThreadRollback.js';
import { useVoiceThreads } from '../../../src/hooks/useVoiceThreads.js';

beforeEach(() => { sessionStorage.clear(); });

describe('assistant tab threads', () => {
  it('keeps drafts, message ids and independent histories when switching and after a refresh', () => {
    const hook = renderHook(() => useVoiceThreads('alice'));
    const first = hook.result.current.activeId;
    act(() => hook.result.current.saveThread({ id:first, conversation:[{id:'m1',role:'user',content:'练习声调'}],
      history:[{role:'user',content:'练习声调'}], draft:'先从第二声开始' }));
    act(() => hook.result.current.newThread());
    const second = hook.result.current.activeId;
    expect(second).not.toBe(first);
    expect(hook.result.current.initialThread.history).toEqual([]);
    act(() => hook.result.current.newThread());
    expect(hook.result.current.activeId).toBe(second);
    act(() => hook.result.current.selectThread(first));
    expect(hook.result.current.initialThread.draft).toBe('先从第二声开始');
    expect(hook.result.current.threads.find(t => t.id===first)?.title).toBe('练习声调');
    hook.unmount();
    const restored = renderHook(() => useVoiceThreads('alice')).result.current;
    expect(restored.activeId).toBe(first);
    expect(restored.initialThread.conversation[0].id).toBe('m1');
    expect(restored.threads).toHaveLength(2);
  });

  it('titles a shortcut-only recommendation by its purpose throughout the exercise', () => {
    const { result } = renderHook(() => useVoiceThreads('alice'));
    const id = result.current.activeId;
    act(() => result.current.saveThread({id, conversation:[
      {id:'reply',role:'assistant',intent:'exercise_recommendation',content:'先读一句。'}
    ], view:'capture',flow:{skill:'sentence_analysis'}}));
    expect(result.current.threads[0].title).toBe('推荐练习卡');
  });

  it('isolates accounts, migrates the single legacy transcript and restores only recording metadata', () => {
    sessionStorage.setItem('vfs-assistant:tab:v1:alice', JSON.stringify({version:1,id:'old',conversation:[
      {role:'assistant',content:'听听上次的两遍。'}],history:[]}));
    const hook = renderHook(({owner}) => useVoiceThreads(owner), {initialProps:{owner:'alice'}});
    const migratedId = hook.result.current.initialThread.conversation[0].id;
    const recording = new Blob(['private-raw-voice']);
    act(() => hook.result.current.saveThread({id:'old',attempts:[{id:'take',blob:recording}]}));
    expect(sessionStorage.getItem('vfs-assistant:tab:v1:alice')).toBeNull();
    act(() => hook.result.current.newThread());
    act(() => hook.result.current.selectThread('old'));
    expect(hook.result.current.initialThread.attempts[0].blob).toBe(recording);
    hook.rerender({owner:'bob'});
    expect(hook.result.current.threads).toHaveLength(1);
    expect(hook.result.current.initialThread.conversation).toEqual([]);
    act(() => hook.result.current.selectThread('old'));
    expect(hook.result.current.activeId).not.toBe('old');
    hook.rerender({owner:'alice'});
    expect(hook.result.current.initialThread.conversation[0].id).toBe(migratedId);
    expect(hook.result.current.initialThread.attempts).toEqual([{id:'take',hasRecording:true}]);
  });


  it('returns a legacy test panel to the model reply without changing model history or recording state', () => {
    const label = '交互式嗓音测试';
    const question = {id:'question', role:'user', content:label};
    const answer = {id:'reply', role:'assistant', model:'gpt-6-luna', content:'请读出材料。',
      actions:[{type:'skill', skill:'interactive_test', label}], boundary:{auditEnd:2}};
    const snapshot = {id:'old', view:'capture', flow:{skill:'interactive_test', itemId:'practice'},
      skillAfterId:'marker', attempts:[{id:'take', status:'ready'}], audit:[{name:'skill.start'}],
      history:[{role:'user',content:label},{role:'assistant',content:answer.content}],
      checkpoint:{coveredMessages:2,summary:'测试'}, conversation:[
        question, answer, {id:'echo', role:'user', content:label},
        {id:'marker', role:'assistant', model:'练习卡', content:label, boundary:{auditEnd:3}},
      ]};
    sessionStorage.setItem('vfs-assistant:threads:v2:alice:old', JSON.stringify({thread:snapshot}));
    const {result} = renderHook(() => useVoiceThreads('alice'));
    expect(result.current.initialThread).toMatchObject({...snapshot, conversation:[question, answer], skillAfterId:'reply'});
  });

  it('restores an explicitly launched card as a timeline entry and preserves genuine lookalikes and receipts', () => {
    const label = '轻松起音';
    const realUser = {id:'real-q',role:'user',content:label};
    const realReply = {id:'real-a',role:'assistant',model:'gpt-6-luna',content:label};
    const receipt = {id:'result',role:'assistant',content:label,model:'本机练习记录',receipt:{eventId:'evt'}};
    const boundary = {auditEnd:4};
    const local = {id:'menu',role:'assistant',content:label,model:'练习卡',boundary};
    const protectedPair = [{id:'u2',role:'user',content:label},
      {...local,id:'non-marker',receipt:{eventId:'evt-2'}}];
    sessionStorage.setItem('vfs-assistant:tab:v1:alice', JSON.stringify({version:1,id:'old',
      conversation:[realUser,realReply,{id:'u1',role:'user',content:label},local,receipt,...protectedPair],
      skillAfterId:'menu',view:'',flow:null}));
    const hook = renderHook(() => useVoiceThreads('alice'));
    const current = hook.result.current.initialThread;
    expect(current.conversation).toEqual([realUser,realReply,
      {id:'menu',role:'skill',content:label,actions:[{type:'skill',skill:'interactive_practice',cardId:'closure',label}],boundary},
      receipt,...protectedPair]);
    expect(current).toMatchObject({view:'',flow:null,skillAfterId:'menu'});
    act(() => hook.result.current.saveThread(current));
    hook.unmount();
    const restored = renderHook(() => useVoiceThreads('alice')).result.current.initialThread;
    expect(restored.conversation).toEqual(current.conversation);
    expect(restored.view).toBe('');
  });

  it('deletes inactive and last active threads durably without touching another account', () => {
    const bobKey='vfs-assistant:threads:v2:bob:shared';
    sessionStorage.setItem(bobKey,JSON.stringify({thread:{id:'shared',conversation:[]}}));
    sessionStorage.setItem('vfs-assistant:tab:v1:alice',JSON.stringify({version:1,id:'shared',draft:'旧记录'}));
    const hook=renderHook(()=>useVoiceThreads('alice'));
    expect(hook.result.current.activeId).toBe('shared');
    act(()=>hook.result.current.newThread());
    const second=hook.result.current.activeId;
    act(()=>{expect(hook.result.current.deleteThread('shared')).toBe(true);});
    expect(hook.result.current.activeId).toBe(second);
    expect(sessionStorage.getItem('vfs-assistant:tab:v1:alice')).toBeNull();
    expect(sessionStorage.getItem(bobKey)).not.toBeNull();
    act(()=>{expect(hook.result.current.deleteThread(second)).toBe(true);});
    const fresh=hook.result.current.activeId;
    expect(fresh).not.toBe(second);
    expect(hook.result.current.initialThread.conversation).toEqual([]);
    hook.unmount();
    const restored=renderHook(()=>useVoiceThreads('alice'));
    expect(restored.result.current.threads.map(t=>t.id)).toEqual([fresh]);
  });

  it('retains a thread if storage refuses deletion and allows retry', () => {
    const hook=renderHook(()=>useVoiceThreads('alice'));
    const id=hook.result.current.activeId;
    act(()=>hook.result.current.saveThread({id,draft:'草稿'}));
    const remove=vi.spyOn(Storage.prototype,'removeItem').mockImplementationOnce(()=>{throw Error('storage_unavailable');});
    try {
      act(()=>{expect(hook.result.current.deleteThread(id)).toBe(false);});
      expect(hook.result.current.initialThread.draft).toBe('草稿');
      expect(hook.result.current.storageIssue).toBe(true);
    } finally { remove.mockRestore(); }
    act(()=>{expect(hook.result.current.deleteThread(id)).toBe(true);});
    expect(hook.result.current.activeId).not.toBe(id);
  });

  it('keeps the previous saved snapshot after quota errors and retries the active thread', () => {
    const hook = renderHook(() => useVoiceThreads('alice'));
    const id = hook.result.current.activeId;
    act(() => hook.result.current.saveThread({id,draft:'已存'}));
    const write = vi.spyOn(Storage.prototype,'setItem').mockImplementation(() => {throw new DOMException('Full','QuotaExceededError');});
    try {
      act(() => hook.result.current.saveThread({id,draft:'还在内存'}));
      expect(hook.result.current.storageIssue).toBe(true);
      expect(hook.result.current.initialThread.draft).toBe('还在内存');
      const reloaded = renderHook(() => useVoiceThreads('alice'));
      expect(reloaded.result.current.initialThread.draft).toBe('已存');
      reloaded.unmount();
    } finally { write.mockRestore(); }
    act(() => hook.result.current.saveThread({id,draft:'还在内存'}));
    expect(hook.result.current.storageIssue).toBe(false);
  });
});

describe('local turn rollback', () => {
  it('restores shortcut turns and excludes later recordings, event drafts and tool evidence', () => {
    const flow={skill:'sentence_analysis',itemId:'old'};
    const kept={id:'old',status:'analyzed',hasRecording:true};
    const savedBlob=new Blob(['sample']);
    const audit=[{name:'audio.analyzed',data:kept},{name:'assistant.chat.request'},
      {name:'audio.analyzed',data:{id:'new'}},{name:'events.record',data:{result:{eventId:'saved'}}}];
    const marker={historyStart:0,auditStart:1,attemptCount:1,draftCount:1,draft:'原草稿',view:'capture',flow,skillAfterId:'card'};
    const conversation=[{id:'card',role:'skill',content:'采样'},{id:'chosen',role:'assistant',intent:'exercise_recommendation',content:'选这张',rollback:marker},
      {role:'assistant',model:'本机练习记录',content:'已保存',receipt:{eventId:'saved'}}];
    const history=[{role:'user',content:'用户选择推荐'},{role:'assistant',content:'选这张',evidence:'此段随回复撤回'}];
    const target=lastVoiceTurn(conversation,history,null,audit);
    expect(target).toMatchObject({id:'chosen',conversationStart:1});
    const before=restoreVoiceTurn(target,{conversation,history,attempts:[{...kept,blob:savedBlob},{id:'new'}],audit,
      drafts:new Map([['old',{payload:{}}],['new',{payload:{}}]]),draft:'刚写的新草稿'});
    expect(before).toMatchObject({conversation:[conversation[0]],history:[],attempts:[{...kept,blob:savedBlob}],
      audit:[audit[0]],draft:'刚写的新草稿',view:'',flow:null,skillAfterId:''});
    expect([...before.drafts.keys()]).toEqual(['old']);
  });

  it('recovers a saved card question even if its older rollback marker holds unrelated text', () => {
    const history = [{role:'user',content:'点评这个字。'}, {role:'assistant',content:'请回听。'}];
    const marker = {historyStart:0,auditStart:0,draft:'另一个草稿'};
    const conversation = [history[0], {...history[1],id:'reply',rollback:marker}];
    expect(lastVoiceTurn(conversation,history,null,[]).marker.draft).toBe(history[0].content);
  });

  it('checks repeated legacy turns against the matching request and checkpoint', () => {
    const pair=[{role:'user',content:'问题'},{role:'assistant',content:'回答'}];
    const audit=['first','second'].flatMap(requestId=>[
      {name:'assistant.chat.request',data:{requestId,message:'问题'}},
      {name:'assistant.chat.result',data:{requestId,result:{reply:'回答'}}}]);
    const conversation=[pair[0],{...pair[1],id:'first',boundary:{auditEnd:2}},pair[0],{...pair[1],id:'second',boundary:{auditEnd:4}}];
    expect(lastVoiceTurn(conversation,[...pair,...pair],{coveredMessages:2},audit)).toMatchObject({
      id:'second',conversationStart:2,marker:{historyStart:2,auditStart:2}});
    expect(lastVoiceTurn(conversation.slice(0,2),pair,{coveredMessages:2},audit.slice(0,2)).reason).toContain('摘要');
  });
});
