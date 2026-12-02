/** Native tool conversations. Keep the provider's full assistant turn for signed function calls. */
import { CoachProviderError, providerHttpError, validModelId } from './anthropicCoach.mjs';

function invalid() { throw new CoachProviderError('invalid_coach_decision'); }
const parse = value => { try { return JSON.parse(value); } catch { return invalid(); } };

export function createModelConversation({ provider, model, apiKey, system, history, message, tools, fetchImpl = fetch, signal }) {
  if (!validModelId(model) || !apiKey || !['openai','anthropic','gemini'].includes(provider)) throw new CoachProviderError('provider_unconfigured');
  const messages = [...history, { role:'user', content:message }];
  const turns = provider === 'gemini' ? messages.map(m => ({role:m.role === 'assistant' ? 'model':'user', parts:[{text:m.content}]})) : messages.slice();
  const functions = tools.map(({name, description, parameters}) => ({name, description, parameters}));
  const google = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent';
  const endpoint = provider === 'openai' ? 'https://api.openai.com/v1/responses' : provider === 'gemini' ? google : 'https://api.anthropic.com/v1/messages';
  const headers = provider === 'openai' ? { authorization:'Bearer ' + apiKey } : provider === 'gemini' ? {'x-goog-api-key':apiKey} : {'x-api-key':apiKey,'anthropic-version':'2023-06-01'};
  function request(results) {
    if (provider === 'openai') {
      for (const r of results) turns.push({type:'function_call_output',call_id:r.id,output:JSON.stringify(r.value)});
      return {model, instructions:system, input:turns, store:false, include:['reasoning.encrypted_content'], max_output_tokens:1800,
        reasoning:{effort:'low'}, tools:functions.map(f => ({type:'function',...f,strict:false}))};
    }
    if (provider === 'anthropic') {
      if (results.length) turns.push({role:'user', content:results.map(r=>({type:'tool_result',tool_use_id:r.id,content:JSON.stringify(r.value)}))});
      return {model,system,max_tokens:1600,messages:turns,tools:functions.map(f=>({name:f.name,description:f.description,input_schema:f.parameters}))};
    }
    if (results.length) turns.push({role:'user',parts:results.map(r=>({functionResponse:{name:r.name,...(r.id.startsWith('local:')?{}:{id:r.id}),response:{result:r.value}}}))});
    return {systemInstruction:{parts:[{text:system}]},contents:turns,
      tools:[{functionDeclarations:functions.map(f => ({name:f.name,description:f.description,parametersJsonSchema:f.parameters}))}],
      generationConfig:{maxOutputTokens:1800,thinkingConfig:{thinkingLevel:'LOW'}}};
  }
  function read(result) {
    let actual, parts, calls, words;
    if (provider === 'openai') {
      if (result.status !== 'completed' || result.error || !Array.isArray(result.output)) invalid();
      actual = result.model;
      turns.push(...result.output);
      calls = result.output.filter(x=>x.type==='function_call').map(x=>({id:x.call_id,name:x.name,args:parse(x.arguments)}));
      words = result.output.filter(x=>x.type==='message' && x.role==='assistant').flatMap(x=>x.content||[]).filter(x=>x.type==='output_text').map(x=>x.text);
    } else if (provider === 'anthropic') {
      if (result.role !== 'assistant' || !['end_turn','tool_use','stop_sequence'].includes(result.stop_reason) || !Array.isArray(result.content)) invalid();
      actual=result.model; parts=result.content;
      turns.push({role:'assistant',content:parts});
      calls=parts.filter(p=>p.type==='tool_use').map(p=>({id:p.id,name:p.name,args:p.input}));
      words=parts.filter(p=>p.type==='text').map(p=>p.text);
    } else {
      const candidate=result.candidates?.[0];
      if (candidate?.finishReason!=='STOP' || !Array.isArray(candidate.content?.parts)) invalid();
      actual=result.modelVersion?.replace(/^models\//,''); parts=candidate.content.parts;
      turns.push(candidate.content);
      calls=parts.filter(p=>p.functionCall).map((p,i)=>({id:p.functionCall.id||'local:'+i,name:p.functionCall.name,args:p.functionCall.args||{}}));
      words=parts.filter(p=>!p.thought && typeof p.text==='string').map(p=>p.text);
    }
    if (!validModelId(actual) || !(actual===model || (actual.startsWith(model+'-') && /^(\d{3}|\d{8}|\d{4}-\d{2}-\d{2})$/.test(actual.slice(model.length+1))))) throw new CoachProviderError('provider_model_mismatch');
    if (calls.length>6 || calls.some(c=>!c.id || typeof c.name!=='string' || !c.args || typeof c.args!=='object' || Array.isArray(c.args))) invalid();
    if (new Set(calls.map(c=>c.id)).size!==calls.length) invalid();
    return {calls,text:words.join('\n').trim().slice(0,6000),model:actual};
  }
  return {async next(results=[]) {
    let response;
    try {
      response=await fetchImpl(endpoint,{method:'POST',redirect:'error',signal:signal || AbortSignal.timeout(22000),
        headers:{'content-type':'application/json',...headers},body:JSON.stringify(request(results))});
    } catch (error) { throw new CoachProviderError(signal?.aborted || error.name==='TimeoutError' ? 'provider_timeout':'provider_unavailable'); }
    if (!response.ok) throw providerHttpError(response.status);
    return read(await response.json());
  }};
}
