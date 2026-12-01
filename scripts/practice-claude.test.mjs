import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { startPracticePreview } from './practice-claude.mjs';

const fakeKey = 'unit-test-placeholder';
const selected = { action: 'switch', cardId: 'word-contrast' };
const model = 'claude-haiku-5-5';

function summary() {
  return {
    mode: 'practice_coach', provider: 'anthropic', trigger: 'stuck',
    summary: {
      currentCardId: 'anchor-ab', completedRounds: 1, quality: 'ok', effort: 'easy',
      preference: 'B', goalFit: 'same', intent: 'switch',
    },
    eligibleChoices: [selected, { action: 'redo', cardId: 'anchor-ab' }],
  };
}

async function preview(t, apiKey = fakeKey, selectedModel = model) {
  const calls = [];
  const service = await startPracticePreview({
    apiKey, model: selectedModel,
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      return Response.json({
        type: 'message', role: 'assistant', model: selectedModel, stop_reason: 'end_turn',
        content: [{ type: 'text', text: JSON.stringify(selected) }],
      });
    },
  });
  t.after(service.close);
  const response = await fetch(service.origin);
  const html = await response.text();
  const session = /data-session="([0-9a-f]{64})"/.exec(html)?.[1];
  assert.ok(session);
  function post(body, headers = {}) {
    return fetch(service.origin + '/coach', {
      method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: { Origin: service.origin, 'Content-Type': 'application/json', 'X-VFS-Session': session, ...headers },
    });
  }
  return { ...service, html, session, calls, post };
}

test('loopback serves the checked-in studio, and no secrets, directory, or cross-origin API', async t => {
  const p = await preview(t);
  assert.match(p.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(!p.html.includes(fakeKey));
  assert.match(p.html, /data-configured="yes"/);
  for (const asset of ['index.html', 'style.css', 'app.js', 'coach.js', 'pitch.js']) {
    const src = await readFile(new URL('../public/practice-lab/' + asset, import.meta.url), 'utf8');
    const response = await fetch(p.origin + '/practice-lab/' + asset);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), src);
  }
  for (const path of ['/package.json', '/.env', '/practice-lab/../package.json', '/practice-lab/']) {
    assert.equal((await fetch(p.origin + path)).status, 404);
  }
  const badOrigin = await p.post(summary(), { Origin: 'https://example.invalid' });
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.headers.get('access-control-allow-origin'), null);
  assert.equal((await p.post(summary(), { 'X-VFS-Session': 'incorrect' })).status, 403);
  const fakeHost = await new Promise((done, fail) => {
    const req = request(p.origin, { headers: { Host: 'example.invalid' } }, response => {
      response.resume(); done(response.statusCode);
    });
    req.on('error', fail);
    req.end();
  });
  assert.equal(fakeHost, 403);
  assert.equal((await p.post(summary(), { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await p.post('a'.repeat(6000))).status, 413);
  assert.equal((await p.post('{')).status, 400);
  assert.equal((await p.post({ ...summary(), provider: 'gemini' })).status, 400);
  assert.equal((await p.post({ ...summary(), audio: 'unreviewed' })).status, 400);
  const pain = summary();
  pain.summary.effort = 'pain';
  assert.equal((await p.post(pain)).status, 422);
  // Over the body cap even without a Content-Length header.
  const status = await new Promise((done, fail) => {
    const req = request(p.origin + '/coach', {
      method: 'POST', headers: { Origin: p.origin, 'X-VFS-Session': p.session, 'Content-Type': 'application/json' },
    }, response => { response.resume(); done(response.statusCode); });
    req.on('error', fail);
    req.write('x'.repeat(3000));
    req.end('x'.repeat(3000));
  });
  assert.equal(status, 413);
  assert.equal(p.calls.length, 0);
});

test('only a request from the studio iframe calls the adapter; the reply carries the actual model', async t => {
  const p = await preview(t);
  const replies = [];
  const child = { postMessage(message, origin) { replies.push({ message, origin }); } };
  let receive;
  const source = await (await fetch(p.origin + '/bridge.js')).text();
  assert.ok(!source.includes(fakeKey));
  runInNewContext(source, {
    window: { location: { origin: p.origin }, addEventListener(type, fn) { if (type === 'message') receive = fn; } },
    document: { getElementById(id) {
      if (id === 'studio') return { contentWindow: child };
      if (id === 'preview') return { dataset: { session: p.session, configured: 'yes' } };
    } },
    fetch: (path, options) => fetch(p.origin + path, { ...options, headers: { ...options.headers, Origin: p.origin } }),
  });
  const requestId = 'aa'.repeat(16);
  const event = { source: child, origin: p.origin, data: { type: 'vfs:coach:hello', requestId } };
  await receive(event);
  assert.equal(replies[0].message.status, 'local-api');
  assert.equal(replies[0].message.providers.join(), 'anthropic');
  const ready = replies[0].message;
  assert.equal(ready.models.length, 8);
  assert.equal(ready.defaultModelId, 'claude-haiku');
  assert.equal(ready.quota, null);
  assert.equal(ready.quotaScope, 'local');
  assert.deepEqual(Array.from(ready.models.filter(row => row.available), row => row.id), ['claude-haiku']);
  assert.equal(replies[0].origin, p.origin);
  assert.equal(p.calls.length, 0);
  event.data = { type: 'vfs:coach:request', requestId, payload: summary() };
  await receive({ ...event, origin: 'https://example.invalid' });
  await receive({ ...event, source: {} });
  await receive({ ...event, data: { ...event.data, requestId: 'invalid' } });
  assert.equal(p.calls.length, 0);
  await receive(event);
  assert.equal(p.calls.length, 1);
  const { url, options } = p.calls[0];
  assert.equal(url, 'https://api.anthropic.com/v1/messages');
  assert.equal(new Headers(options.headers).get('authorization'), 'Bearer ' + fakeKey);
  assert.equal(JSON.parse(options.body).model, model);
  const actual = replies[1].message;
  assert.deepEqual(JSON.parse(JSON.stringify(actual)), {
    type: 'vfs:coach:response', requestId, provider: 'anthropic', model, modelId: 'claude-haiku',
    decision: selected, quota: null, quotaScope: 'local',
  });
  await receive(event);
  assert.equal(p.calls.length, 1);
});

test('without a key, a valid request stays local; configured usage is capped', async t => {
  const local = await preview(t, '');
  assert.match(local.html, /data-configured="no"/);
  const disabled = await local.post(summary());
  assert.equal(disabled.status, 503);
  assert.equal((await disabled.json()).error, 'provider_unconfigured');
  assert.equal(local.calls.length, 0);
  const bounded = await preview(t);
  for (let i = 0; i < 12; i += 1) {
    const response = await bounded.post(summary());
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  }
  assert.equal((await bounded.post(summary())).status, 429);
  assert.equal(bounded.calls.length, 12);
});

test('a local credential can call only the exact model selected at launch', async t => {
  const p = await preview(t, fakeKey, 'claude-sonnet-5-5');
  assert.match(p.html, /Claude Sonnet 5.5/);
  for (const body of [summary(), { ...summary(), modelId: 'claude-haiku' }, { ...summary(), modelId: 'claude-opus' }]) {
    const refused = await p.post(body);
    assert.equal(refused.status, 409);
    assert.equal((await refused.json()).error, 'model_unavailable');
  }
  assert.equal((await p.post({ ...summary(), modelId: 'not-in-catalog' })).status, 400);
  assert.equal(p.calls.length, 0);
  const accepted = await p.post({ ...summary(), modelId: 'claude-sonnet' });
  assert.equal(accepted.status, 200);
  const result = await accepted.json();
  assert.equal(result.modelId, 'claude-sonnet');
  assert.equal(result.model, 'claude-sonnet-5-5');
  assert.equal(result.quota, null);
  assert.equal(result.quotaScope, 'local');
  assert.equal(JSON.parse(p.calls[0].options.body).model, result.model);
});

test('an unlisted model configured on the host cannot silently switch to a listed model', async t => {
  const p = await preview(t, fakeKey, 'claude-unknown-version');
  assert.match(p.html, /data-configured="no"/);
  assert.equal((await p.post({ ...summary(), modelId: 'claude-haiku' })).status, 503);
  assert.equal(p.calls.length, 0);
});
