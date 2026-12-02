/**
 * Run the checked-in practice studio privately on the loopback interface.
 * Node 20+. No installation is required. Credentials are used only by the
 * loopback process. Audio is opt-in and supported by the Gemini feedback adapter.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { generateAnthropicCoach, resolveAnthropicConfig } from '../lambda-functions/gemini-proxy/anthropicCoach.mjs';
import { generateGemini } from '../lambda-functions/gemini-proxy/geminiCoach.mjs';
import { generatePracticeFeedback, runPracticeFeedback } from '../lambda-functions/gemini-proxy/practiceFeedback.mjs';
import { runCoach } from '../lambda-functions/gemini-proxy/practiceCoach.mjs';
import { DEFAULT_PRACTICE_MODEL_ID, getPracticeModelCatalog, resolvePracticeModel } from '../lambda-functions/gemini-proxy/practiceModels.mjs';

const ASSETS = new Map([
  ['/practice-lab/index.html', 'text/html; charset=utf-8'],
  ['/practice-lab/style.css', 'text/css; charset=utf-8'],
  ['/practice-lab/pitch.js', 'text/javascript; charset=utf-8'],
  ['/practice-lab/coach.js', 'text/javascript; charset=utf-8'],
  ['/practice-lab/feedback.js', 'text/javascript; charset=utf-8'],
  ['/practice-lab/listening-demo.js', 'text/javascript; charset=utf-8'],
  ['/practice-lab/app.js', 'text/javascript; charset=utf-8'],
]);
const BODY_LIMIT = 4096;
const FEEDBACK_BODY_LIMIT = 264 * 1024; // Two three-second mono PCM16 16 kHz WAV clips, base64, and JSON.
const HOURLY_LIMIT = 12;
const API = '/coach';
const FEEDBACK_API = '/feedback';
const JSON_TYPE = 'application/json; charset=utf-8';

// This function is served as an external browser script. Its only capability
// is a short-lived loopback nonce, and it never receives an API credential.
function connectFrame(catalog) {
  const iframe = document.getElementById('studio');
  const config = document.getElementById('preview');
  const available = config.dataset.configured === 'yes';
  const origin = window.location.origin;
  const requested = new Set();
  const providers = [...new Set(catalog.models.filter(model => model.available).map(model => model.provider))];

  window.addEventListener('message', async (event) => {
    const child = iframe.contentWindow;
    const message = event.data;
    if (event.origin !== origin || event.source !== child || !message ||
        typeof message.requestId !== 'string' || !/^[a-f0-9]{32}$/.test(message.requestId)) return;
    const reply = (type, contents) => child.postMessage({
      type: 'vfs:coach:' + type, requestId: message.requestId, ...contents,
    }, origin);
    if (message.type === 'vfs:coach:hello') {
      reply('ready', {
        available, status: available ? 'local-api' : 'unconfigured',
        providers,
        ...catalog, quota: null, quotaScope: 'local',
      });
      return;
    }
    if (message.type !== 'vfs:coach:request' || requested.has(message.requestId)) return;
    const feedback = message.payload?.mode === 'practice_feedback';
    if (!available || !providers.includes(message.payload?.provider)) {
      reply('response', { error: 'provider_unconfigured' });
      return;
    }
    requested.add(message.requestId);
    if (requested.size > 128) requested.delete(requested.values().next().value);
    try {
      const response = await fetch(feedback ? '/feedback' : '/coach', {
        method: 'POST', credentials: 'omit', redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'X-VFS-Session': config.dataset.session },
        body: JSON.stringify(message.payload),
      });
      const result = await response.json();
      if (!response.ok || !result.success) {
        reply('response', { error: result.error || 'provider_unavailable', quota: null, quotaScope: 'local' });
        return;
      }
      reply('response', {
        provider: result.provider, model: result.model, modelId: result.modelId,
        ...(feedback ? { source: result.source, feedback: result.feedback } : { decision: result.decision }),
        quota: null, quotaScope: 'local',
      });
    } catch {
      reply('response', { error: 'provider_unavailable' });
    }
  });
}

function page(session, configuredModels) {
  const available = configuredModels.length > 0;
  const status = available ? configuredModels.map(item => item.label).join('、') + ' · 使用本机 API 凭证，每小时最多 12 次。VFS 账户点数不扣除。'
    : '当前可试玩已录制的点评示例。连接实时模型时，请在本机设置 GEMINI_API_KEY 或 ANTHROPIC_API_KEY 后重启预览。';
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>本机练声室 · VFS Tracker</title><style>' +
    '*{box-sizing:border-box}body{margin:0;height:100vh;height:100dvh;display:flex;flex-direction:column;' +
    'font:15px/1.5 system-ui,sans-serif;color:#29233a;background:#f7f7fb}' +
    'header{padding:8px 16px;border-bottom:1px solid #ded9e9}iframe{border:0;flex:1;width:100%;min-height:0}' +
    '</style><script defer src="/bridge.js"></script></head><body>' +
    '<header id="preview" data-configured="' + (available ? 'yes' : 'no') + '" data-session="' + session + '">' +
    '<strong>本机预览</strong> · ' + status + '</header>' +
    '<iframe id="studio" title="VFS 练声室" src="/practice-lab/index.html" allow="microphone"></iframe>' +
    '</body></html>';
}

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': JSON_TYPE });
  res.end(JSON.stringify(value));
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      return { status: 413 };
    }
    chunks.push(chunk);
  }
  try {
    return { value: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } catch {
    return { status: 400 };
  }
}

/** Start on a random IPv4 loopback port. Tests can substitute a mock API fetch. */
export async function startPracticePreview({
  apiKey = process.env.ANTHROPIC_API_KEY, model = process.env.ANTHROPIC_MODEL,
  geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_GEMINI_API,
  geminiModel = process.env.GEMINI_MODEL || 'gemini-4-hydrogen', fetchImpl = globalThis.fetch,
} = {}) {
  const session = randomBytes(32).toString('hex');
  let config;
  try {
    config = await resolveAnthropicConfig({ ANTHROPIC_API_KEY: apiKey, ANTHROPIC_MODEL: model });
  } catch (error) {
    if (error.code !== 'provider_unconfigured') throw error;
  }
  // Match the exact API model configured at launch separately for each provider.
  const catalog = getPracticeModelCatalog(item => (item.provider === 'anthropic' && item.modelId === config?.model)
    || (item.provider === 'gemini' && Boolean(geminiKey?.trim()) && item.modelId === geminiModel));
  const configuredModels = catalog.models.filter(item => item.available);
  const completedFeedback = new Map();
  let origin;
  let authority;
  let count = 0;
  let windowEnds = 0;
  let busy = false;

  function reserve() {
    const now = Date.now();
    if (now >= windowEnds) {
      windowEnds = now + 60 * 60 * 1000;
      count = 0;
    }
    if (count >= HOURLY_LIMIT) return false;
    count += 1;
    return true;
  }

  async function serve(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const isShell = req.url === '/';
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
      "media-src 'self' blob:; img-src 'self' data:; base-uri 'none'; form-action 'none'; " +
      (isShell ? "frame-src 'self'; frame-ancestors 'none'; connect-src 'self'" :
        "frame-ancestors 'self'; connect-src 'none'"));
    res.setHeader('Permissions-Policy', 'microphone=(self), camera=(), geolocation=()');
    if (req.headers.host !== authority) return json(res, 403, { error: 'forbidden' });
    if ((req.url === API || req.url === FEEDBACK_API) && req.method === 'POST') {
      const feedback = req.url === FEEDBACK_API;
      const limit = feedback ? FEEDBACK_BODY_LIMIT : BODY_LIMIT;
      if (req.headers.origin !== origin || req.headers['x-vfs-session'] !== session) {
        return json(res, 403, { error: 'forbidden' });
      }
      if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '')) {
        return json(res, 415, { error: 'json_required' });
      }
      if (Number(req.headers['content-length']) > limit) {
        req.resume();
        return json(res, 413, { error: 'request_too_large' });
      }
      const { value, status } = await readBody(req, limit);
      if (status) return json(res, status, { error: status === 413 ? 'request_too_large' : 'invalid_coach_request' });
      const invalid = () => json(res, 400, { error: 'invalid_coach_request' });
      if (!value || value.mode !== (feedback ? 'practice_feedback' : 'practice_coach')
          || !['gemini', 'anthropic'].includes(value.provider)) return invalid();
      // The historical Claude client had no modelId; a different price/model needs explicit selection.
      const chosenId = value.modelId ?? (!feedback && value.provider === 'anthropic' ? DEFAULT_PRACTICE_MODEL_ID : null);
      const selected = resolvePracticeModel(chosenId);
      if (!selected || selected.provider !== value.provider) return invalid();
      if (!configuredModels.some(row => row.provider === selected.provider)) return json(res, 503, { error: 'provider_unconfigured' });
      if (!configuredModels.some(row => row.id === selected.id)) return json(res, 409, { error: 'model_unavailable' });
      if (value.expectedPoints !== undefined && value.expectedPoints !== selected.multiplier) {
        return json(res, 409, { error: 'coach_price_changed' });
      }
      const signature = feedback ? createHash('sha256').update(JSON.stringify(value)).digest('hex') : null;
      const previous = feedback && completedFeedback.get(value.requestId);
      if (previous) {
        if (previous.signature !== signature) return json(res, 409, { error: 'coach_request_completed' });
        return json(res, 200, previous.body);
      }
      if (busy) return json(res, 429, { error: 'provider_rate_limited' });
      busy = true;
      try {
        const settings = { apiKey: selected.provider === 'gemini' ? geminiKey : config.apiKey, model: selected.modelId, fetchImpl };
        const result = feedback
          ? await runPracticeFeedback(value, 'local-preview', {
            reserve,
            generate: (prompt, choice, clips) => generatePracticeFeedback({
              ...settings, model: choice.modelId, provider: choice.provider, prompt, clips,
            }),
          })
          : await runCoach(value, 'local-preview', {
            reserve,
            generate: async prompt => selected.provider === 'gemini'
              ? generateGemini(settings, prompt)
              : { ...await generateAnthropicCoach({ ...settings, prompt }), provider: 'anthropic' },
          });
        const body = { ...result.body, ...(result.body.success ? { modelId: selected.id } : {}),
          quota: null, quotaScope: 'local' };
        if (feedback && result.body.success) {
          // Save a fingerprint and the short reply, never a copy of the recording.
          completedFeedback.set(value.requestId, { signature, body });
          if (completedFeedback.size > 32) completedFeedback.delete(completedFeedback.keys().next().value);
        }
        return json(res, result.status, body);
      } finally {
        busy = false;
      }
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method_not_allowed' });
    let contentType;
    let data;
    if (isShell) {
      contentType = 'text/html; charset=utf-8';
      data = page(session, configuredModels);
    } else if (req.url === '/bridge.js') {
      contentType = 'text/javascript; charset=utf-8';
      data = '(' + connectFrame.toString() + ')(' + JSON.stringify(catalog) + ');';
    } else if (ASSETS.has(req.url)) {
      contentType = ASSETS.get(req.url);
      data = await readFile(new URL('../public' + req.url, import.meta.url));
    } else {
      return json(res, 404, { error: 'not_found' });
    }
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(req.method === 'HEAD' ? undefined : data);
  }

  const server = createServer({ headersTimeout: 10_000, requestTimeout: 15_000, maxHeaderSize: 8192 }, (req, res) => {
    serve(req, res).catch(() => {
      if (!res.headersSent) json(res, 500, { error: 'provider_unavailable' });
      else res.destroy();
    });
  });
  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', fail);
      done();
    });
  });
  authority = '127.0.0.1:' + server.address().port;
  origin = 'http://' + authority;
  return { origin, close: () => new Promise((done, fail) => server.close(error => error ? fail(error) : done())) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  startPracticePreview().then(preview => {
    console.log('VFS 本机练声室：' + preview.origin + '/  （Ctrl+C 结束）');
  }).catch(() => {
    console.error('练声室未能启动。请使用 Node.js 20 或更新版本，在完整的仓库检出中运行。');
    process.exitCode = 1;
  });
}
