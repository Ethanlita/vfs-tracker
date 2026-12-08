/** 仅供显式本机预览配置加载。计划、事件、授权与录音均走正式服务，存储限制在当前进程。 */
import { randomUUID } from 'node:crypto';
import { listeningDirections } from '../../../lambda-functions/gemini-proxy/assistantListening.mjs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const mount = '/__voice_assistant_preview';
const cookieName = 'vfs_assistant_local_fixture';
const days = [1, 2, 3, 4, 5, 6, 7];
const loadService = name => import(pathToFileURL(resolve('lambda-functions/gemini-proxy', name + '.mjs')).href);

function localDatabase() {
  const accounts = new Map(), events = new Map(), objects = new Map();
  let version = 0;
  const store = {
    async readState(owner) {
      return structuredClone(accounts.get(owner) || { revision: 0, plans: [], session: null });
    },
    async saveState(owner, revision, next) {
      if ((accounts.get(owner)?.revision || 0) !== revision) return false;
      accounts.set(owner, structuredClone(next));
      return true;
    },
    async *eventPages(owner) {
      yield [...events.values()].filter(row => row.userId === owner);
    },
    async readEvent(owner, id) { return events.get(owner + '/' + id) || null; },
    async insertEvent(row) {
      const key = row.userId + '/' + row.eventId;
      const existing = events.get(key);
      if (existing) return existing;
      events.set(key, structuredClone(row));
      return null;
    },
  };
  const storage = {
    async read(key) { return objects.get(key) || null; },
    async write(key, body, type, match) {
      const current = objects.get(key);
      if (match ? current?.etag !== match : Boolean(current)) {
        throw Object.assign(new Error('revision_conflict'), { name: 'PreconditionFailed' });
      }
      objects.set(key, { body: Buffer.from(body), type, etag: String(++version) });
    },
    async remove(key) { objects.delete(key); },
    async list(prefix, cursor, limit) {
      const keys = [...objects.keys()].filter(k => k.startsWith(prefix)).sort();
      const idx = cursor ? keys.findIndex(k => k > cursor) : 0;
      const page = idx < 0 ? [] : keys.slice(idx, idx + limit);
      return { keys: page, nextCursor: page.length && idx + limit < keys.length ? page.at(-1) : undefined };
    },
  };
  return { store, storage };
}

// Mirror the request-scoped progress reader using the same fixture and profile as the backing store.
function localProgress() {
  const active = new Map();
  const key = (owner, requestId, progressId) => JSON.stringify([owner, requestId, progressId]);
  return {
    async open(owner, requestId, progressId) {
      const id = key(owner, requestId, progressId);
      const stages = [];
      active.set(id, stages);
      return {
        async record(stage) { if (stages.at(-1) !== stage) stages.push(stage); },
        async close() { active.delete(id); },
      };
    },
    async read(owner, requestId, progressId) {
      return active.get(key(owner, requestId, progressId))?.slice() || [];
    },
  };
}

const quota = { limit: 24, remaining: 24 };
const catalog = { defaultModelId: 'fixture', models: [
  { id: 'fixture', label: '本机示范回复', available: true, multiplier: 0 },
], quota };
/** 本机示范按当前录音实测选择回听位置，展示真实模型在该次请求中能看到的证据。 */
function previewObservation(observations) {
  const take = observations?.current;
  const parts = take?.syllables || take?.replaySegments || [];
  const audible = parts.filter(p => Number.isFinite(p.rmsDbfs) && p.rmsDbfs >= -62);
  if (!audible.length) return '可以回听这一遍，再用平常说话的节奏读一次，选一个想比较的地方。';
  const supported = listeningDirections(take);
  const chosen = supported.includes(observations.focus) ? observations.focus : supported[0];
  const position = p => (p.char ? (take.alignmentStatus === 'candidate' ? '估算的' : '')+'「'+p.char+'」' : '区段')+
    '（'+p.startSec.toFixed(2)+'–'+p.endSec.toFixed(2)+' 秒）';
  if (chosen === 'timbre') {
    const keys = [['f2Hz','第二共振峰','Hz'],['f1Hz','第一共振峰','Hz'],['f3Hz','第三共振峰','Hz'],['highLowBandDb','高低频带能量比','dB']];
    for (const [key, label, unit] of keys) {
      const matches = audible.filter(p => Number.isFinite(p[key]));
      if (!matches.length) continue;
      const first = matches.find(p => p.pinyin && matches.some(q => q !== p && q.pinyin === p.pinyin)) || matches[0];
      const other = matches.find(p => p !== first && first.pinyin && p.pinyin === first.pinyin);
      const value = p => p[key]+' '+unit;
      if (other) return position(first)+'和'+position(other)+'的'+label+'分别为 '+value(first)+'、'+value(other)+
        '。先点开两字核对范围，听听这两个元音的明暗是否相近。下一遍只试着把你更喜欢的那一个读法带到另一个字上。';
      return position(first)+'的'+label+'为 '+value(first)+'。先回听这段元音，再用相近的音高和音量读同一句。对照同一处，哪一遍的音色更接近你的目标？';
    }
  }
  if (chosen === 'pitch') {
    const part = audible.find(p => Number.isFinite(p.medianF0Hz));
    if (part) return position(part)+'的可信帧基频中位数为 '+part.medianF0Hz+' Hz。回听这段声音，再用说话时舒服的音高试一次。两遍的音高走向听起来一样吗？';
  }
  if (chosen === 'voiceQuality') {
    const part = audible.find(p => Number.isFinite(p.periodicity));
    if (part) return position(part)+'的可信帧周期性为 '+part.periodicity+'。回听声音刚开始的地方，感受起音的轻重。下一遍试着轻声说给近处的人听，哪次起音更合你心意？';
  }
  if (audible.length >= 2) {
    const a = audible[0], b = audible[1];
    return position(a)+'到'+position(b)+'之间相隔约 '+(b.startSec-a.endSec).toFixed(2)+
      ' 秒。连续回听这两处，下一遍只试着把这个间隔稍微留长一点。连起来听时，你更喜欢哪种节奏？';
  }
  return position(audible[0])+'的相对电平为 '+audible[0].rmsDbfs+' dBFS。回听这段，下一遍在同一距离再读一次，比较两次的轻重。';
}

/** 点评和选卡都经过正式的工具及事件校验，仅替换模型和点数服务。 */
async function previewPracticeTurn(fixture, profile, input) {
  const { dispatchVoiceAssistant } = await loadService('voiceAssistantService');
  const observation = previewObservation(input.observations);
  const reason = input.observations ? observation : '已有可回听的测量，先用两遍相同材料找出自己喜欢的听感。';
  const nextCheck = '回听同一句的句尾，比较哪一遍更轻松。';
  const reply = input.intent === 'exercise_recommendation' ? reason + nextCheck :
    input.practiceRecord?.breathing ? '这轮三步呼吸练习已完成。回想哪一步最轻松，下次仍用这个节奏。' : '我看到了这轮测量。'+observation;
  const model = '本机示范回复';
  return dispatchVoiceAssistant(
    { ...input, mode:'voice_assistant', modelId:'gpt-6-luna', expectedPoints:1 }, profile, null, {
      store:fixture.dispatch, progress:fixture.progress, makeId:randomUUID,
      settings:async () => ({ dailyPoints:24, disabledModels:[], modelMultipliers:{} }),
      config:async () => ({ model }),
      reserve:async () => ({ ok:true, reservationToken:'preview-only' }),
      commit:async () => ({ ok:true, ...quota, used:0 }),
      release:async () => {},
      model:({ tools }) => ({
        next:async results => {
          if (results.length) return { model, text:reply, calls:[] };
          const calls = [];
          // 只在正式服务开放完成工具时作出保存决定，检查实际的工具写入和回执。
          if (tools.some(tool => tool.name === 'complete_current_practice')) {
            calls.push({ id:'preview-finish', name:'complete_current_practice', args:{} });
          }
          if (input.intent === 'exercise_recommendation') calls.push({ id:'preview-card', name:'open_skill', args:{
            skill:'exercise_recommendation', cardId:'anchor-ab', evidenceId:input.observations ? 'current' : 'recent-1', reason, nextCheck,
          } });
          return { model, text:calls.length ? '' : reply, calls };
        },
      }),
    });
}

async function initialize() {
  const db = localDatabase();
  const [{ runAssistantStore }, { runAssistantFeedback }, { runReminderSettings }, { messageFor }] = await Promise.all([
    loadService('assistantStore'), loadService('assistantFeedback'),
    import(pathToFileURL(resolve('lambda-functions/practice-reminders/settings.mjs')).href),
    import(pathToFileURL(resolve('lambda-functions/practice-reminders/delivery.mjs')).href),
  ]);
  const reminders = new Map();
  const reminderStore = {
    async read(owner) { return structuredClone(reminders.get(owner) || null); },
    async save(owner, previous, next) {
      if ((reminders.get(owner)?.revision || 0) !== (previous?.revision || 0)) return false;
      reminders.set(owner, structuredClone(next));
      return true;
    },
  };
  function dispatch(owner, op, input = {}) {
    if (op === 'reminder.preferences') {
      const claims = { sub: owner, 'cognito:username': owner, email: owner + '@example.invalid', email_verified: 'true' };
      return runReminderSettings(claims, input, { store: reminderStore, available: true, now: Date.now });
    }
    return op.startsWith('feedback.')
      ? runAssistantFeedback(owner, op, input, { storage: db.storage })
      : runAssistantStore(owner, op, input, { store: db.store });
  }
  await dispatch('a', 'plan.create', { expectedRevision: 0, plan: {
    id: 'sample-daily', title: '每日两项短练', days, items: [
      { id: 'sample-vowel', exerciseId: 'resonance', title: '轻哼与元音共鸣' },
      { id: 'sample-onset', exerciseId: 'closure', title: '轻松起音' },
    ],
  } });
  const mail = messageFor({ ownerId: 'sample', unsubscribeToken: 'A'.repeat(43) }, 'reader@example.invalid', {
    PRACTICE_REMINDERS_FROM: 'sender@example.invalid',
    PRACTICE_REMINDERS_APP_URL: 'https://example.invalid/mypage?tab=practice#practice-reminder',
    PRACTICE_REMINDERS_UNSUBSCRIBE_URL: 'https://example.invalid/practice-reminders/unsubscribe',
  }).Content.Simple;
  return { id: randomUUID(), dispatch, progress:localProgress(), sampleMail: { subject: mail.Subject.Data, body: mail.Body.Text.Data } };
}

async function readBody(req) {
  const chunks = [];
  let len = 0;
  for await (const chunk of req) {
    len += chunk.length;
    if (len > 4.5 * 1024 * 1024) throw Object.assign(new Error('本次传输超出预览限制'), { status: 413 });
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { throw Object.assign(new Error('无效的预览输入'), { status: 400 }); }
  if (len > 1024 * 1024 && body?.op !== 'feedback.begin') {
    throw Object.assign(new Error('本次传输超出预览限制'), { status: 413 });
  }
  return body;
}

function send(res, status, data) {
  res.statusCode = status;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

/** 专用本地入口中使用，正式 Vite 和生产应用均不注册该路由。 */
export function voiceAssistantPreview() {
  const fixtures = new Map();
  return { name: 'voice-assistant-local-preview', apply: 'serve', configureServer(server) {
    server.middlewares.use(mount, async (req, res) => {
      // 既要求回环地址，也要求浏览器的 Origin 精确指向本机预览。
      const host = req.headers.host;
      const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
      const validHost = /^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(host || '');
      if (!local || !validHost || req.method !== 'POST' || req.headers.origin !== 'http://' + host) {
        send(res, 403, { error: '此接口仅用于本机浏览器预览' }); return;
      }
      try {
        const key = (req.headers.cookie || '').split(';').map(x => x.trim())
          .find(x => x.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
        let fixture = key ? fixtures.get(key) : null;
        if (req.url === '/open') {
          if (!fixture) {
            fixture = await initialize();
            const token = randomUUID();
            fixtures.set(token, fixture);
            res.setHeader('Set-Cookie', cookieName + '=' + token + '; HttpOnly; SameSite=Strict; Path=' + mount);
          }
          send(res, 200, { id: fixture.id, sampleMail: fixture.sampleMail }); return;
        }
        if (!fixture) { send(res, 401, { error: '本机预览已结束，请刷新' }); return; }
        if (req.url !== '/call') { send(res, 404, { error: '未知入口' }); return; }
        const { profile, op, input } = await readBody(req);
        if (!['a','b'].includes(profile) || typeof op !== 'string' || typeof input !== 'object' || !input) {
          send(res, 400, { error: '无效的示例账户或操作' }); return;
        }
        if (op === 'turn.progress') {
          const stages = await fixture.progress.read(profile, input.requestId, input.progressId);
          send(res, 200, { success:true, stages }); return;
        }
        if (op === 'catalog') { send(res, 200, catalog); return; }
        if (op === 'chat' && (input.observations || input.practiceRecord || input.intent === 'exercise_recommendation')) {
          const { status, body } = await previewPracticeTurn(fixture, profile, input);
          send(res, status, body); return;
        }
        if (op === 'chat') {
          const progress = input.progressId && await fixture.progress.open(profile, input.requestId, input.progressId);
          try {
            await progress?.record('get_practice_state');
            const state = await fixture.dispatch(profile,'state.get');
            await progress?.record('query_events');
            const history = await fixture.dispatch(profile,'events.query', { limit:5 });
            await progress?.record('analyze');
            const answer = input.observations
              ? measurementReply
              : '这个示例账户有 ' + state.plans.length + ' 份计划、' + history.total + ' 条事件。可以从今天的第一项未完成练习继续。';
            send(res, 200, { success:true, reply:answer, model:'本机示范回复', quota, citations:[],
              actions:[{ type:'skill', skill:'today_practice', label:'继续示例计划' }],
              toolActivity:['state.get','events.query'], trace:{ fixture:true, state, history } });
          } finally { await progress?.close(); }
          return;
        }
        send(res, 200, await fixture.dispatch(profile, op, input));
      } catch (error) {
        send(res, error.status || error.statusCode || 500, { error: error.code || error.message || '预览操作失败' });
      }
    });
  } };
}
