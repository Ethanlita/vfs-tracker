// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { publishKnowledge } from '../../../scripts/publish-assistant-knowledge.mjs';

const internal='/docs?doc='+encodeURIComponent('tutorial/数据记录使用指南.md');
const external='https://www.cuh.nhs.uk/patient-information/humming-exercises/';
const rows=[{id:'one',title:'记录',url:internal,revision:'r1',text:'记录资料。'},{id:'two',title:'哼鸣',url:external,revision:'r2',text:'轻松哼鸣。'}];
function server() {
  let store, n=0, wrong=false;
  const files=new Set(), attached=new Map(), deletes=[];
  const fetchImpl=vi.fn(async(url,req)=>{
    const path=new URL(url).pathname.split('/v1/')[1], method=req.method || 'GET';
    const payload=typeof req.body==='string'?JSON.parse(req.body):{};
    let data;
    if(method==='GET'&&path==='vector_stores')data={data:store?[store]:[],has_more:false};
    else if(method==='POST'&&path==='vector_stores'){store={id:'vs_test',metadata:payload.metadata,status:'completed'};data=store;}
    else if(method==='POST'&&path==='files'){const id='file-'+(++n);files.add(id);data={id};}
    else if(method==='POST'&&path==='vector_stores/vs_test/files'){
      const item={id:payload.file_id,attributes:payload.attributes,status:'completed'};
      attached.set(item.id,item);data=item;
    } else if(method==='GET'&&path==='vector_stores/vs_test/files')data={data:[...attached.values()],has_more:false};
    else if(method==='POST'&&path==='vector_stores/vs_test/search'){
      const i=payload.query.includes('剑桥')?1:0;
      data={data:wrong?[]:[{attributes:{section:rows[i].id,revision:rows[i].revision}}]};
    } else if(method==='POST'&&path==='vector_stores/vs_test'){store={...store,metadata:payload.metadata,usage_bytes:123};data=store;}
    else if(method==='DELETE'){deletes.push(path);data={deleted:true};}
    else throw new Error('Unexpected '+method+' '+path);
    return {ok:true,json:async()=>data,status:200};
  });
  return {opts:{key:'fixture',fetchImpl,preview:true,wait:async()=>{}},deletes,breakSearch(){wrong=true;}};
}
it('verifies two real-retriever receipts and reuses every indexed file for repeat publication',async()=>{
  const {opts}=server();
  const first=await publishKnowledge(rows,opts);
  expect(first).toMatchObject({vectorStoreId:'vs_test',sections:2,uploadedThisRun:2,created:true,usageBytes:123});
  expect(first.checks.map(c=>c.retrieval)).toEqual(['openai_vector','openai_vector']);
  const second=await publishKnowledge(rows,{...opts,expectedBlob:first.gitBlob});
  expect(second).toMatchObject({created:false,uploadedThisRun:0,corpusSha256:first.corpusSha256});
});
it('cleans only its own store and uploads on failed semantic smoke',async()=>{
  const newStore=server();newStore.breakSearch();
  await expect(publishKnowledge(rows,newStore.opts)).rejects.toThrow('Real vector search');
  expect(newStore.deletes.sort()).toEqual(['files/file-1','files/file-2','vector_stores/vs_test']);
  const prior=server();await publishKnowledge(rows,prior.opts);prior.breakSearch();
  await expect(publishKnowledge(rows,prior.opts)).rejects.toThrow('Real vector search');
  expect(prior.deletes).toEqual([]);
});
it('fails before network access if the opt-in digest does not match',async()=>{
  const {opts}=server();
  await expect(publishKnowledge(rows,{...opts,expectedBlob:'9'.repeat(40)})).rejects.toThrow('does not match');
  expect(opts.fetchImpl).not.toHaveBeenCalled();
});
