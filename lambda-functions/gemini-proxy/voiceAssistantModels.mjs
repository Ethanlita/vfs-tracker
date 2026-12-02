/** Native tool conversations. Keep the provider's full assistant turn for signed function calls. */
import { CoachProviderError, providerHttpError, validModelId } from './anthropicCoach.mjs';

import { CONTEXT_WINDOW, OUTPUT_RESERVE, contextError } from './assistantContext.mjs';

export const ASSISTANT_MAX_OUTPUT_TOKENS = OUTPUT_RESERVE;

function invalid() { throw new CoachProviderError('invalid_coach_decision'); }
const parse = value => { try { return JSON.parse(value); } catch { return invalid(); } };

export function createModelConversation({ provider, model, apiKey, system, history, message, tools, fetchImpl = fetch, signal, compaction = false }) {
  if (!validModelId(model) || !apiKey || !['openai','anthropic','gemini'].includes(provider)) throw new CoachProviderError('provider_unconfigured');
  const messages = [...history, { role:'user', content:message }];
  const turns = provider === 'gemini' ? messages.map(m => ({role:m.role === 'assistant' ? 'model':'user', parts:[{text:m.content}]})) : messages.slice();
  const functions = tools.map(({name, description, parameters}) => ({name, description, parameters}));
  const google = 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent';
  const endpoint = provider === 'openai' ? 'https://api.openai.com/v1/responses' : provider === 'gemini' ? google : 'https://api.anthropic.com/v1/messages';
  const headers = provider === 'openai' ? { authorization:'Bearer ' + apiKey } : provider === 'gemini' ? {'x-goog-api-key':apiKey} : {'x-api-key':apiKey,'anthropic-version':'2023-06-01'};
  const effort = compaction ? 'low' : 'medium';
  function request(results) {
    if (provider === 'openai') {
      for (const r of results) turns.push({type:'function_call_output',call_id:r.id,output:JSON.stringify(r.value)});
      return {model, instructions:system, input:turns, store:false, include:['reasoning.encrypted_content'], max_output_tokens:ASSISTANT_MAX_OUTPUT_TOKENS,
        reasoning:{effort}, tools:functions.map(f => ({type:'function',...f,strict:false}))};
    }
    if (provider === 'anthropic') {
      if (results.length) turns.push({role:'user', content:results.map(r=>({type:'tool_result',tool_use_id:r.id,content:JSON.stringify(r.value)}))});
      return {model,system,max_tokens:ASSISTANT_MAX_OUTPUT_TOKENS,thinking:{type:'adaptive'},output_config:{effort},messages:turns,tools:functions.map(f=>({name:f.name,description:f.description,input_schema:f.parameters}))};
    }
    if (results.length) turns.push({role:'user',parts:results.map(r=>({functionResponse:{name:r.name,...(r.id.startsWith('local:')?{}:{id:r.id}),response:{result:r.value}}}))});
    return {systemInstruction:{parts:[{text:system}]},contents:turns,
      ...(functions.length ? {tools:[{functionDeclarations:functions.map(f => ({name:f.name,description:f.description,parametersJsonSchema:f.parameters}))}]} : {}),
      generationConfig:{maxOutputTokens:ASSISTANT_MAX_OUTPUT_TOKENS,thinkingConfig:{thinkingLevel:effort.toUpperCase()}}};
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
    return {calls,text:words.join('\n').trim(),model:actual};
  }
  let lastPayload, lastCount;
  async function measure(payload, exact = false) {
    const json = JSON.stringify(payload);
    if (json === lastPayload && (!exact || lastCount.method === 'provider')) return lastCount;
    // A conservative text-byte envelope keeps short requests off the provider's counting endpoints.
    const upper = Buffer.byteLength(json) + turns.length * 32 + functions.length * 128 + 2048;
    let count = { tokens: upper, method: 'utf8_bound' };
    if (exact || upper > CONTEXT_WINDOW - ASSISTANT_MAX_OUTPUT_TOKENS - 4000) {
      let url, body, key;
      if (provider === 'openai') {
        url = endpoint + '/input_tokens'; key = 'input_tokens';
        body = { model, input: payload.input, instructions: system, tools: payload.tools };
      } else if (provider === 'anthropic') {
        url = endpoint + '/count_tokens'; key = 'input_tokens';
        body = { model, messages: payload.messages, system, tools: payload.tools, thinking: payload.thinking };
      } else {
        url = google.replace(':generateContent', ':countTokens'); key = 'totalTokens';
        body = { generateContentRequest: { ...payload, model: 'models/' + model } };
      }
      const timeout = AbortSignal.timeout(4500);
      try {
        const response = await fetchImpl(url, { method:'POST', redirect:'error', headers:{'content-type':'application/json',...headers},
          signal:signal ? AbortSignal.any([signal,timeout]) : timeout, body:JSON.stringify(body) });
        if (!response.ok) throw Error('count_failed');
        const value = (await response.json())[key];
        if (!Number.isSafeInteger(value) || value < 1) throw Error('invalid_count');
        count = { tokens:value, method:'provider' };
      } catch {
        if (signal?.aborted) throw contextError('assistant_context_count_failed', 502);
        // The byte bound is safe even if the provider's counter is temporarily unavailable.
      }
    }
    lastPayload = json;
    lastCount = count;
    return count;
  }
  return { measure: ({ exact = false } = {}) => measure(request([]), exact), async next(results=[]) {
    const payload = request(results);
    const input = await measure(payload);
    if (input.tokens + ASSISTANT_MAX_OUTPUT_TOKENS > CONTEXT_WINDOW) throw contextError('assistant_context_limit');
    let response;
    try {
      response=await fetchImpl(endpoint,{method:'POST',redirect:'error',signal:signal || AbortSignal.timeout(22000),
        headers:{'content-type':'application/json',...headers},body:JSON.stringify(payload)});
    } catch (error) { throw new CoachProviderError(signal?.aborted || error.name==='TimeoutError' ? 'provider_timeout':'provider_unavailable'); }
    if (!response.ok) throw providerHttpError(response.status);
    return read(await response.json());
  }};
}
