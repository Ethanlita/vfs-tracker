/** HTTP 入口回归测试使用模拟用户池、公钥和上传者。测试不会连接 AWS 或模型。 */
import { test } from 'node:test';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { strict as assert } from 'node:assert';
import { generateKeyPairSync, sign } from 'node:crypto';
import { Readable } from 'node:stream';
const relayUrl = process.env.ATTACHMENT_BUILT_ENTRY
  ? new URL('attachmentRelay.mjs',pathToFileURL(resolve(process.env.ATTACHMENT_BUILT_ENTRY)))
  : new URL('../lambda-functions/gemini-proxy/attachmentRelay.mjs',import.meta.url);
const {attachmentHandler, cognitoOwnerVerifier} = await import(relayUrl.href);

const MIB = 1024 * 1024;
const origin = 'https://vfs-tracker.app';
const poolId = 'us-east-1_demo', clientId = 'democlient';
const issuer = `https://cognito-idp.us-east-1.amazonaws.com/${poolId}`;
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength:2048 });
const verifyOwner = cognitoOwnerVerifier({ region:'us-east-1', poolId, clientId, getKey:async () => publicKey });
function idToken(patch = {}, key = privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const json = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const input = json({alg:'RS256',kid:'test'}) + '.' + json({iss:issuer, aud:clientId, iat:now, exp:now + 600, token_use:'id', sub:'user-a', ...patch});
  return input + '.' + sign('RSA-SHA256',Buffer.from(input),key).toString('base64url');
}
function form(sizes = [50], turn = {mode:'voice_assistant'}) {
  const data = new FormData(); data.set('turn',JSON.stringify(turn));
  for (let i = 0; i < sizes.length; i++) data.append('file',new Blob([new Uint8Array(sizes[i])],{type:'audio/wav'}),`test-${i}.wav`);
  return data;
}
async function invoke({data = form(), token = idToken(), headers = {}, method = 'POST', path = '/attachments', dispatch, split = 64 * 1024 } = {}) {
  const wire = new Response(data), bytes = Buffer.from(await wire.arrayBuffer());
  function* chunks() { for (let off = 0; off < bytes.length; off += split) yield bytes.subarray(off,off+split); }
  const req = Object.assign(Readable.from(chunks()), { headers:{ 'content-type':wire.headers.get('content-type'), origin, authorization:`Bearer ${token}`, ...headers }, method, url:path });
  let body; const responseHeaders = {};
  const res = {setHeader(name,value) { responseHeaders[name] = value; }, end(s) { body = s ? JSON.parse(s) : undefined; }};
  let calls = 0;
  await attachmentHandler({origins:new Set([origin]),verifyOwner,dispatch(...args) {
    calls++; return dispatch ? dispatch(...args) : {status:200,body:{success:true}};
  }})(req,res);
  return {status:res.statusCode, body, headers:responseHeaders, calls};
}

test('checks Cognito signature, issuer, audience, expiration and token_use before parsing the multipart body',async () => {
  const other = generateKeyPairSync('rsa',{modulusLength:2048});
  for (const token of [idToken({iss:'wrong'}),idToken({aud:'wrong'}),idToken({token_use:'access'}),idToken({exp:1}),idToken({},other.privateKey),'invalid']) {
    const r = await invoke({token,headers:{'content-type':'invalid'}});
    assert.equal(r.status,401); assert.equal(r.calls,0); assert.equal(r.body.error,'authentication_required');
  }
});
test('rejects outside origins and provides bounded preflight headers on the real attachment route',async () => {
  assert.equal((await invoke({headers:{origin:'https://example.org'}})).status,403);
  assert.equal((await invoke({method:'GET'})).status,405);
  assert.equal((await invoke({path:'/wrong'})).status,404);
  const r = await invoke({method:'OPTIONS'}); assert.equal(r.status,204); assert.equal(r.calls,0);
  assert.equal(r.headers['Access-Control-Allow-Origin'],origin); assert.equal(r.headers['Cache-Control'],'no-store');
});
test('passes the verified owner and ordered raw files separately to the existing quota-controlled turn',async () => {
  const turn = {mode:'voice_assistant',message:'listen',ownerId:'cannot-override-identity'};
  const r = await invoke({data:form([8*MIB, 6*MIB, 2*MIB],turn),dispatch(got,owner,logger,files) {
    assert.deepEqual(got,turn); assert.equal(owner,'user-a'); assert.equal(logger,undefined);
    assert.deepEqual(files.map(f=>[f.name, f.mimeType, f.bytes.length]),[['test-0.wav','audio/wav',8*MIB],['test-1.wav','audio/wav',6*MIB],['test-2.wav','audio/wav',2*MIB]]);
    return {status:429,body:{success:false,error:'quota_exceeded'}};
  }});
  assert.equal(r.status,429);assert.equal(r.calls,1);assert.equal(r.body.error,'quota_exceeded');
});
test('rejects single/aggregate oversize, excessive files and oversized JSON, including chunked requests',async () => {
  for(const [data,expected] of [[form([8*MIB+1]),413],[form([7*MIB,7*MIB,2*MIB+1]),413],[form([1,1,1,1]),413],[form([1],{message:'x'.repeat(4*MIB)}),413]]) {
    const r = await invoke({data});assert.equal(r.status,expected);assert.equal(r.calls,0);
  }
  const declared = await invoke({headers:{'content-length':String(21*MIB)}});assert.equal(declared.status,413);assert.equal(declared.calls,0);
});
test('requires exactly one JSON turn and at least one nonempty file; unknown or duplicate parts do not reach dispatcher',async () => {
  const badJson = form(); badJson.set('turn','not JSON'); const unknown = form(); unknown.set('x','extra');
  const duplicate = form(); duplicate.append('turn','{}'); const missing = form(); missing.delete('turn');
  const wrongFile = form();wrongFile.delete('file');wrongFile.set('files',new Blob(['a']),'bad.wav');
  for(const data of [badJson,unknown,duplicate,missing,wrongFile,form([]),form([0])]) {
    const r = await invoke({data});assert.equal(r.status,400);assert.equal(r.calls,0);
  }
});

test('serves real HTTP multipart including streaming/chunked bodies, and rejects excess bytes after the form',async t => {
  const calls = [];
  const server = createServer(attachmentHandler({origins:new Set([origin]),verifyOwner,dispatch(turn, owner, _, files) {
    calls.push([turn.message,owner,files[0].bytes.toString()]); return {status:200,body:{success:true,reply:'ok'}};
  }}));
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const url = `http://127.0.0.1:${server.address().port}/attachments`;
  const data = new FormData(); data.set('turn',JSON.stringify({message:'listen'}));data.append('file',new Blob(['source-bytes'],{type:'text/plain'}),'sample.txt');
  const envelope = new Response(data), bytes = Buffer.from(await envelope.arrayBuffer());
  const headers = { 'Content-Type':envelope.headers.get('content-type'), Authorization:`Bearer ${idToken()}`, Origin:origin };
  const ok = await fetch(url,{method:'POST',headers,duplex:'half',body:Readable.from([bytes.subarray(0,100),bytes.subarray(100)])});
  assert.equal(ok.status,200); assert.deepEqual(await ok.json(),{success:true,reply:'ok'});
  const over = await fetch(url,{method:'POST',headers,duplex:'half',body:Readable.from([bytes,Buffer.alloc(21*MIB)])});
  assert.equal(over.status,413); assert.equal((await over.json()).error,'attachment_too_large');
  assert.deepEqual(calls,[['listen','user-a','source-bytes']]);
});

if (process.env.ATTACHMENT_BUILT_ENTRY) {
  test('starts the packaged Web Function with its real dispatcher, rejects unsigned requests',async t => {
    Object.assign(process.env, {AWS_REGION:'us-east-1', AWS_LAMBDA_HTTP_ENDPOINT:'127.0.0.1:0',
      COGNITO_POOL_ID:poolId, COGNITO_WEB_CLIENT_ID:clientId, ATTACHMENT_ALLOWED_ORIGINS:origin});
    const { server } = await import(pathToFileURL(resolve(process.env.ATTACHMENT_BUILT_ENTRY)).href);
    if (!server.listening) await once(server,'listening');
    t.after(() => new Promise(done => { server.close(done); server.closeAllConnections(); }));
    const r = await fetch(`http://127.0.0.1:${server.address().port}/attachments`,{method:'POST'});
    assert.equal(r.status,401); assert.equal((await r.json()).error,'authentication_required');
  });
}
