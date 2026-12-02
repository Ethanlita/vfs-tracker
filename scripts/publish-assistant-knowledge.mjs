/** Stage an immutable public knowledge snapshot and test it with the same retriever as the Agent. */
import { createHash } from 'node:crypto';
import { searchKnowledge } from '../lambda-functions/gemini-proxy/voiceAssistantKnowledge.mjs';
const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms));
const scope = 'vfs-tracker-public-voice-assistant';
export async function publishKnowledge(rows, { key, preview = false, expectedBlob, fetchImpl = fetch, verify = searchKnowledge, wait = sleep } = {}) {
  if (!key) throw Error('OPENAI_API_KEY is required to publish public knowledge.');
  const bytes = Buffer.from(JSON.stringify(rows)+'\n','utf8');
  const release = createHash('sha256').update(bytes).digest('hex');
  const blob = createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
  if (expectedBlob && expectedBlob!==blob) throw Error('Release trigger does not match the exact public knowledge snapshot');
  const metadata={scope,release,kind:preview?'preview':'release'};
  async function api(path,method='GET',payload) {
    const form=payload instanceof FormData;
    for(let attempt=0;attempt<4;attempt++) {
      const res=await fetchImpl('https://api.openai.com/v1/'+path,{
        method,redirect:'error',signal:AbortSignal.timeout(30000),
        headers:{authorization:'Bearer '+key,...(!payload||form?{}:{'content-type':'application/json'})},
        body:!payload||form?payload:JSON.stringify(payload),
      });
      // A 429 declined the request. Do not retry an ambiguous non-idempotent upload or create.
      if(attempt<3&&(res.status===429||method==='GET'&&res.status>=500)){
        const seconds=Number(res.headers.get('retry-after'));
        await wait((seconds>0?Math.min(15,seconds):2**attempt)*1000); continue;
      }
      if(!res.ok)throw Error('OpenAI '+method+' '+path.split('/')[0]+' returned HTTP '+res.status);
      return res.json();
    }
  }
  async function* pages(path) {
    let after='';
    for(;;) {
      const page=await api(path+'?limit=100'+(after?'&after='+encodeURIComponent(after):''));
      if(!Array.isArray(page.data))throw Error('Invalid OpenAI resource list');
      yield* page.data;
      if(!page.has_more)break;
      if(!page.last_id || page.last_id===after)throw Error('Invalid OpenAI page cursor');
      after=page.last_id;
    }
  }
  let store, created=false;
  for await(const s of pages('vector_stores')){
    if(s.metadata?.scope===scope&&s.metadata?.release===release&&s.metadata?.kind===metadata.kind&&s.status!=='expired'){store=s;break;}
  }
  if(!store){
    store=await api('vector_stores','POST',{name:'VFS public voice '+release.slice(0,12),metadata:{...metadata,state:'building'},
      ...(preview?{expires_after:{anchor:'last_active_at',days:30}}:{})});
    created=true;
  }
  const prefix='vector_stores/'+store.id+'/files', uploaded=[];
  try {
    const required=new Map(rows.map(row=>[row.id,row])), existing=new Map();
    if(!created)for await(const f of pages(prefix)){
      if(required.get(f.attributes?.section)?.revision===f.attributes?.revision)existing.set(f.attributes.section,f);
    }
    let index=0,failure;
    async function worker() {
      // One file per versioned section preserves reproducible source IDs in returned vector metadata.
      while(!failure&&index<rows.length){
        const row=rows[index++];
        try{
          let item=existing.get(row.id);
          if(!item){
            const form=new FormData();
            form.append('purpose','assistants');
            if(preview){form.append('expires_after[anchor]','created_at');form.append('expires_after[seconds]',String(30*86400));}
            form.append('file',new Blob([row.title+'\n'+row.heading+'\n'+row.text],{type:'text/plain'}),row.id+'.txt');
            const file=await api('files','POST',form); uploaded.push(file.id);
            item=await api(prefix,'POST',{file_id:file.id,attributes:{section:row.id,revision:row.revision}});
          }
          const deadline=Date.now()+150000;
          while(item.status==='in_progress'&&Date.now()<deadline){await wait(1200);item=await api(prefix+'/'+item.id);}
          if(item.status!=='completed')throw Error('Indexing failed for public section '+row.id);
        }catch(error){failure=error;}
      }
    }
    await Promise.all([worker(),worker(),worker(),worker()]);
    if(failure)throw failure;
    const questions=[
      {query:'在 VFS Tracker 怎样记录新的事件和自我练习？', expected:'/docs?doc='+encodeURIComponent('tutorial/数据记录使用指南.md')},
      {query:'剑桥大学医院如何从轻轻闭唇哼鸣练到元音、词和短句？', expected:'https://www.cuh.nhs.uk/patient-information/humming-exercises/'},
    ];
    const checks=[];
    for (const {query,expected} of questions){
      let match;
      // Newly completed stores may take a few seconds to become searchable.
      for(let attempt=0;attempt<3&&!match;attempt++) {
        const result=await verify(query,{sections:rows,vectorId:store.id,getKey:async()=>key,fetchImpl});
        if(result.retrieval==='openai_vector')match=result.sources.find(s=>s.url===expected||s.url.startsWith(expected+'#'));
        if(!match&&attempt<2)await wait(1600*(attempt+1));
      }
      if(!match)throw Error('Real vector search did not return the expected reviewed source: '+expected);
      checks.push({query,section:match.id,url:match.url,revision:match.revision,retrieval:'openai_vector'});
    }
    const finalized=await api('vector_stores/'+store.id,'POST',{metadata:{...metadata,state:'verified'}});
    return {vectorStoreId:store.id,corpusSha256:release,gitBlob:blob,sections:rows.length,created,
      uploadedThisRun:uploaded.length,usageBytes:finalized.usage_bytes??null,expiresAt:finalized.expires_at??null,
      fileRetention:preview?'30 days from original upload':'until explicitly deleted',checks,verifiedAt:new Date().toISOString()};
  }catch(cause){
    // Delete only resources just created by THIS invocation. Never sweep other stores, even on a failed recheck.
    const cleanupFailed=[];
    if(created)try{await api('vector_stores/'+store.id,'DELETE');}catch{cleanupFailed.push(store.id);}
    for(const id of uploaded)try{await api('files/'+id,'DELETE');}catch{cleanupFailed.push(id);}
    if(cleanupFailed.length)throw Error(cause.message+'; cleanup requires review for: '+cleanupFailed.join(','));
    throw cause;
  }
}
