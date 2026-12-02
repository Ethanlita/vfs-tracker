import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
