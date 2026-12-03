// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createAssistantProgress } from '../../../lambda-functions/gemini-proxy/assistantProgress.mjs';
import { dispatchVoiceAssistant } from '../../../lambda-functions/gemini-proxy/voiceAssistantService.mjs';

function memory() {
  const rows=new Map();
  return {
    read: async owner=>structuredClone(rows.get(owner)),
    async replace(owner,before,after) {
      if(JSON.stringify(rows.get(owner))!==JSON.stringify(before))return false;
      rows.set(owner,structuredClone(after));return true;
    },
    async change(owner,key,lease,stages) {
      const row=rows.get(owner);
      if(row?.[key]?.lease!==lease)throw Error('lease lost');
      if(stages)row[key].stages=[...stages];else delete row[key];
    }
  };
}

describe('scoped live status of an assistant turn',()=>{
  it('only exposes real stages of one owner and request and cannot be overwritten by another turn',async()=>{
    const db=memory();
    const progress=createAssistantProgress(()=>db);
    const [a,b]=await Promise.all([progress.open('a','same','tab1'),progress.open('a','another','tab2')]);
    await a.record('analyze');await a.record('query_events');await a.record('query_events');await a.record('private note');
    await b.record('search_knowledge');
    expect(await progress.open('a','same','tab1')).toBeNull();
    const deps={progress,reserve:vi.fn(),model:vi.fn(),store:vi.fn()};
    const lookup=(owner,requestId,progressId)=>dispatchVoiceAssistant({mode:'assistant_action',op:'turn.progress',
      input:{requestId,progressId}},owner,null,deps);
    expect((await lookup('a','same','tab1')).body.stages).toEqual(['analyze','query_events']);
    expect((await lookup('b','same','tab1')).body.stages).toEqual([]);
    expect((await lookup('a','same','tab2')).body.stages).toEqual([]);
    expect((await lookup('a','invalid!','tab1')).status).toBe(400);
    expect((await lookup(null,'same','tab1')).status).toBe(401);
    expect(deps.reserve).not.toHaveBeenCalled();expect(deps.model).not.toHaveBeenCalled();expect(deps.store).not.toHaveBeenCalled();
    await a.close();
    expect((await lookup('a','same','tab1')).body.stages).toEqual([]);
    expect((await lookup('a','another','tab2')).body.stages).toEqual(['search_knowledge']);
  });
  it('expires abandoned requests; a slow writer cannot change or delete the next lease',async()=>{
    let now=0;
    const db=memory(),progress=createAssistantProgress(()=>db,()=>now);
    const old=await progress.open('a','turn','attempt');
    await old.record('analyze');
    now+=100_000;
    expect(await progress.read('a','turn','attempt')).toEqual([]);
    const next=await progress.open('a','turn','attempt');
    await next.record('get_practice_state');await old.record('query_events');await old.close();
    expect(await progress.read('a','turn','attempt')).toEqual(['get_practice_state']);
  });
});
