/* Card selection sends structured practice fields; clip feedback requires explicit audio consent. */
(function (win) {
  'use strict';

  const CARDS = [
    { id: 'anchor-ab', stage: 'anchor', title: '同一句，选你愿意保留的听感',
      instruction: '先像平时聊天那样说「我把地图递给你」。听 A 和 B 的「递给你」，选更接近自己目标的一次；分不出也可以。',
      sample: '我把地图递给你' },
    { id: 'word-contrast', stage: 'anchor', title: '从轻哼接到「递给你」',
      instruction: '舒服地轻哼一下 mmm，接一个短短的「咪」，再自然地说「递给你」。只试一遍，然后回到原句。让「递」的四声自然往下。',
      sample: '我把地图递给你' },
    { id: 'phrase-focus', stage: 'anchor', title: '用日常的「衣」接回聊天',
      instruction: '像说「衣服」那样说一个「衣」，嘴角可以轻轻舒展。接着像把东西递给朋友一样说原句；听「递给你」是否仍然自然、舒服。',
      sample: '我把地图递给你' },
    { id: 'transfer-read', stage: 'transfer', title: '换一句，试试能否带过去',
      instruction: '先不看曲线，自然说「把地址发给我吧」。这次回听的是「地址」的「地 dì」；与这句话自己的前一次录音比较。',
      sample: '把地址发给我吧' },
    { id: 'transfer-free', stage: 'free', title: '不看稿，自己说一句',
      instruction: '想象正给朋友发语音，用自己的话说一句日常请求。回放整句，听听是否像你想要的说话方式、说起来是否轻松。',
      sample: '' },
    { id: 'rest', stage: 'rest', title: '先休息',
      instruction: '结束这轮，放下麦克风。想继续时再从舒服的日常声音开始。', sample: '' }
  ];

  const ACTIVE = ['anchor-ab', 'word-contrast', 'phrase-focus', 'transfer-read', 'transfer-free'];
  const OPTIONS = {
    quality: ['ok', 'insufficient', 'unknown'],
    effort: ['easy', 'some', 'high', 'pain', 'unknown'],
    preference: ['A', 'B', 'same', 'unsure'],
    goalFit: ['closer', 'same', 'farther', 'unsure'],
    intent: ['continue', 'switch', 'repeat', 'advance', 'pause']
  };
  const ACTIONS = {
    choose: '选这种练法', switch: '换一种练法', redo: '再录一次',
    advance: '进入下一步', transfer: '试试迁移', pause: '暂停'
  };
  const SOURCES = {
    rules: '本地规则', fixed: '固定顺序', ai: '在线 AI 选卡', manual: '手动导入选卡'
  };
  function getCards() { return CARDS.map(function (card) { return { ...card }; }); }
  function normalize(state) {
    state = state && typeof state === 'object' ? state : {};
    const out = {
      currentCardId: ACTIVE.includes(state.cardId) ? state.cardId : 'anchor-ab',
      completedRounds: Number.isInteger(state.completedRounds)
        ? Math.min(99, Math.max(0, state.completedRounds)) : 0
    };
    for (const key of Object.keys(OPTIONS)) {
      const defaultValue = key === 'intent' ? 'continue' :
        key === 'preference' || key === 'goalFit' ? 'unsure' : 'unknown';
      out[key] = OPTIONS[key].includes(state[key]) ? state[key] : defaultValue;
    }
    const e = state.evidence;
    if (e && out.quality === 'ok' && out.currentCardId !== 'transfer-free' &&
        e.targetId === 'di4' && Array.isArray(e.clips) && e.clips.length === 2 &&
        e.clips[0] === 'A' && e.clips[1] === 'B' &&
        ['higher', 'lower', 'similar', 'uncalibrated', 'unknown'].includes(e.pitchDirection) &&
        (e.deltaSt === null || (Number.isFinite(e.deltaSt) && Math.abs(e.deltaSt) <= 12))) {
      out.evidence = { targetId: 'di4', clips: ['A', 'B'],
        pitchDirection: e.deltaSt === null ? 'unknown' : e.pitchDirection,
        deltaSt: e.deltaSt === null ? null : Math.sign(e.deltaSt) * Math.round(Math.abs(e.deltaSt) * 2) / 2 };
    }
    return out;
  }
  function paused(s) { return s.effort === 'pain' || s.effort === 'high' || s.intent === 'pause'; }
  function validTrigger(trigger) { return trigger === 'round-complete' || trigger === 'stuck'; }
  function choice(action, cardId) { return { action, cardId }; }
  function sameChoice(a, b) { return a && b && a.action === b.action && a.cardId === b.cardId; }

  function easier(id) {
    if (id === 'anchor-ab' || id === 'phrase-focus') return 'word-contrast';
    if (id === 'word-contrast') return 'phrase-focus';
    return 'phrase-focus';
  }
  function next(id) {
    if (id === 'anchor-ab' || id === 'word-contrast') return choice('advance', 'phrase-focus');
    if (id === 'phrase-focus') return choice('transfer', 'transfer-read');
    if (id === 'transfer-read') return choice('transfer', 'transfer-free');
    return choice('pause', 'rest');
  }
  function fixedNext(id) {
    if (id === 'anchor-ab') return choice('choose', 'word-contrast');
    return next(id);
  }

  function reasonFor(s, trigger, mode) {
    if (s.effort === 'pain') return '你报告了疼痛，这轮在这里结束。';
    if (s.effort === 'high') return '你报告这轮很费力，可以先休息。';
    if (s.intent === 'pause') return '按你的选择暂停，之后可从舒服的练法重新开始。';
    if (s.quality === 'insufficient') return '本次录音可用的声音太少；可以回听、换练法或重录。';
    if (mode === 'fixed') return '固定对照按同一顺序给练法，方便与自适应教练比较。';
    if (s.intent === 'repeat') return '保留你选择的练法，再录一次观察能否重现。';
    if (s.intent === 'switch' || (trigger === 'stuck' && s.intent !== 'advance')) return '先把任务缩短或换一个切入点，再回到原句。';
    if (s.intent === 'advance') return '按你的选择换一个语境试试，并在听回放时确认感受。';
    if (s.goalFit === 'closer' && (s.preference === 'A' || s.preference === 'B')) {
      return '你偏好 ' + s.preference + '，并觉得更接近目标。换材料后仍可用耳朵比较。';
    }
    if (s.goalFit === 'farther') return '你觉得偏离了目标，换一张卡，只调整一件事。';
    if (s.preference === 'A' || s.preference === 'B') return '你偏好 ' + s.preference + '。保留喜欢的版本作参照，再比较一遍。';
    return '还没有清楚的偏好，可以先听一遍再决定要保留什么。';
  }
  function plan(state, options) {
    const trigger = options && options.trigger;
    if (!validTrigger(trigger)) return null;
    const mode = options.mode === 'fixed' ? 'fixed' : 'adaptive';
    const s = normalize(state);
    const stop = choice('pause', 'rest');
    const repeat = choice('redo', s.currentCardId);
    const alternate = choice('switch', easier(s.currentCardId));
    let primary;
    let choices;
    let allowModelAdvance = false;
    if (paused(s)) {
      primary = stop;
      choices = [stop];
    } else if (s.quality === 'insufficient') {
      primary = s.intent === 'switch' ? alternate : repeat;
      choices = [primary, repeat, alternate, stop];
    } else if (mode === 'fixed') {
      primary = trigger === 'stuck' || s.intent === 'repeat' ? repeat : fixedNext(s.currentCardId);
      choices = [primary, repeat, stop];
    } else {
      const step = next(s.currentCardId);
      const select = choice('choose', s.currentCardId);
      const wantsTransfer = s.goalFit === 'closer' && (s.preference === 'A' || s.preference === 'B')
        && (s.effort === 'easy' || s.effort === 'some') && s.quality === 'ok' && s.completedRounds > 0;
      allowModelAdvance = wantsTransfer && trigger === 'round-complete';
      const anchor = s.currentCardId === 'anchor-ab' || s.currentCardId === 'word-contrast'
        || s.currentCardId === 'phrase-focus';
      const transfer = anchor ? choice('transfer', 'transfer-read') : step;
      if (s.intent === 'repeat') primary = repeat;
      else if (s.intent === 'switch') primary = alternate;
      else if (s.intent === 'advance') primary = allowModelAdvance ? transfer : step;
      else if (trigger === 'stuck' || s.goalFit === 'farther') primary = alternate;
      else if (allowModelAdvance) primary = transfer;
      else if (s.preference === 'A' || s.preference === 'B') primary = select;
      else primary = repeat;
      choices = [primary, select, repeat, alternate];
      choices.push(step);
      if (allowModelAdvance) choices.push(transfer);
      choices.push(stop);
    }
    choices = choices.filter(function (item, index, items) {
      return items.findIndex(function (other) { return sameChoice(item, other); }) === index;
    });
    const modelChoices = choices.filter(function (item) {
      return allowModelAdvance || (item.action !== 'advance' && item.action !== 'transfer');
    });
    return { trigger, mode, summary: s, primary, choices, modelChoices, reason: reasonFor(s, trigger, mode) };
  }
  function detail(item, summary) {
    const card = CARDS.find(function (entry) { return entry.id === item.cardId; });
    const hasPreference = summary && (summary.preference === 'A' || summary.preference === 'B');
    const clipRef = card.stage === 'anchor' ? (hasPreference ? summary.preference : 'both') : 'none';
    const materialId = { anchor: 'map-di4', transfer: 'address-di4', free: 'own-sentence', rest: null }[card.stage];
    return { ...item, title: card.title, instruction: card.instruction, sample: card.sample,
      stage: card.stage, actionLabel: ACTIONS[item.action], clipRef, materialId,
      targetId: card.stage === 'anchor' || card.stage === 'transfer' ? 'di4' : null };
  }
  function makeResult(p, selected, source, status) {
    const alternatives = p.choices.filter(function (item) { return !sameChoice(item, selected); }).map(function (item) { return detail(item, p.summary); });
    const reason = sameChoice(selected, p.primary) ? p.reason : {
      choose: '可用选定练法继续比较两次录音。', redo: '再录一遍，以确认刚才的差别是否容易重现。',
      switch: '换一张卡，每次比较一个变化。', advance: '下一步换一个表达长度，听听效果能否保留。',
      transfer: '换到新材料，试试不看提示时能否保留想要的听感。', pause: '这轮先结束，想继续时可以再来。'
    }[selected.action];
    const e = p.summary.evidence;
    let evidenceNote = '';
    if (e && e.deltaSt !== null && !paused(p.summary)) {
      const word = p.summary.currentCardId === 'transfer-read' ? '地' : '递';
      const amount = (e.deltaSt > 0 ? '+' : '') + e.deltaSt;
      evidenceNote = '在两次确认的「' + word + '」上，B 相对 A 的中位基频约为 ' + amount + ' 半音。';
      if (e.pitchDirection === 'uncalibrated' || e.pitchDirection === 'unknown') {
        evidenceNote += '个人重测误差尚未确定，可以回听这一小段。';
      }
    }
    const statusLabel = status === 'invalid' ? '在线选卡无效，已使用本地规则。'
      : status === 'unavailable' ? '在线教练暂时不可用，已使用本地规则。' : '';
    return { ...detail(selected, p.summary), reason, evidenceNote, source, sourceLabel: SOURCES[source],
      status: status || 'ready', statusLabel, alternatives };
  }
  function decide(state, options) {
    const p = plan(state, options);
    return p ? makeResult(p, p.primary, p.mode === 'fixed' ? 'fixed' : 'rules') : null;
  }
  function getAvailableActions(state, trigger, mode) {
    const p = plan(state, typeof trigger === 'object' ? trigger : { trigger, mode });
    return p ? p.choices.map(function (item) { return detail(item, p.summary); }) : [];
  }
  function mayAsk(p) {
    return p && p.modelChoices.length > 1 && p.mode !== 'fixed' && !paused(p.summary) && p.summary.quality !== 'insufficient'
      && p.summary.intent === 'continue';
  }
  function modelPayload(p, provider, selected) {
    return { mode: 'practice_coach', provider, ...selected, trigger: p.trigger, summary: p.summary,
      eligibleChoices: p.modelChoices.map(function (c) { return choice(c.action, c.cardId); }) };
  }
  function approved(p, value) {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).length !== 2 || !Object.prototype.hasOwnProperty.call(value, 'action') ||
        !Object.prototype.hasOwnProperty.call(value, 'cardId')) return null;
    return p.modelChoices.find(function (item) { return sameChoice(item, value); }) || null;
  }

  const MESSAGE = 'vfs:coach:';

  function hostMessage(type, responseType, payload, signal, timeoutMs) {
    return new Promise(function (resolve, reject) {
      const origin = win.location && win.location.origin;
      if (!origin || origin === 'null' || !win.parent || win.parent === win ||
          !win.crypto || typeof win.crypto.getRandomValues !== 'function') {
        reject(new Error('unavailable'));
        return;
      }
      const bytes = win.crypto.getRandomValues(new Uint8Array(16));
      const requestId = Array.from(bytes, function (byte) {
        return byte.toString(16).padStart(2, '0');
      }).join('');
      let timer;
      function finish(handler, value) {
        win.removeEventListener('message', receive);
        if (signal) signal.removeEventListener('abort', cancel);
        win.clearTimeout(timer);
        handler(value);
      }
      function cancel() { finish(reject, new Error('cancelled')); }
      function receive(event) {
        const data = event.data;
        if (event.origin !== origin || event.source !== win.parent || !data ||
            data.type !== MESSAGE + responseType || data.requestId !== requestId) return;
        finish(resolve, data);
      }
      if (signal && signal.aborted) {
        reject(new Error('cancelled'));
        return;
      }
      win.addEventListener('message', receive);
      if (signal) signal.addEventListener('abort', cancel, { once: true });
      timer = win.setTimeout(function () { finish(reject, new Error('timeout')); }, timeoutMs);
      try {
        const message = { type: MESSAGE + type, requestId: requestId };
        if (payload) message.payload = payload;
        win.parent.postMessage(message, origin);
      } catch {
        finish(reject, new Error('unavailable'));
      }
    });
  }

  const providerNames = { anthropic: 'Claude', gemini: 'Gemini', openai: 'OpenAI' };
  const isUUID = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
  const validKey = value => typeof value === 'string' && /^[a-z0-9][a-z0-9.-]{0,79}$/.test(value);
  const validApiModel = value => typeof value === 'string' && /^[a-z0-9][a-z0-9._:/-]{0,119}$/i.test(value);
  const validCost = value => Number.isInteger(value) && value > 0 && value <= 1000;
  const connectionStates = ['signed-in', 'local-api', 'unconfigured', 'sign-in-required', 'offline', 'catalog-unavailable'];

  function readQuota(q) {
    if (!q || !['limit', 'used', 'remaining'].every(key => Number.isSafeInteger(q[key]) && q[key] >= 0) ||
      q.remaining > q.limit || !(q.nextResetAt === null || (typeof q.nextResetAt === 'string' &&
        q.nextResetAt.length <= 40 && Number.isFinite(Date.parse(q.nextResetAt))))) return null;
    return { limit: q.limit, used: q.used, remaining: q.remaining, nextResetAt: q.nextResetAt };
  }

  function readCatalog(reply) {
    const seen = new Set();
    const models = [];
    const verifiedAt = typeof reply.verifiedAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(reply.verifiedAt)
      && Number.isFinite(Date.parse(reply.verifiedAt)) ? reply.verifiedAt : null;
    if (Array.isArray(reply.models)) {
      for (const row of reply.models.slice(0, 50)) {
        if (!row || !validKey(row.id) || seen.has(row.id) || typeof row.provider !== 'string' || !Object.hasOwn(providerNames, row.provider)) continue;
        seen.add(row.id);
        const named = validApiModel(row.modelId) && typeof row.label === 'string' && row.label.trim().length > 0 && row.label.length <= 100;
        const knownCost = validCost(row.multiplier);
        const available = reply.available === true && row.available === true && named && verifiedAt !== null && row.verified !== false && knownCost && !row.reason;
        const reason = (!named || !verifiedAt || row.verified === false) ? 'unverified' : !knownCost ? 'unknown-cost' : row.reason || 'model_unavailable';
        models.push({ id: row.id, label: named ? row.label : row.id, provider: row.provider,
          modelId: named ? row.modelId : null, multiplier: knownCost ? row.multiplier : null,
          available, reason: available ? null : reason });
      }
    }
    return { models, defaultModelId: validKey(reply.defaultModelId) ? reply.defaultModelId : null,
      verifiedAt,
      quota: readQuota(reply.quota), providers: [...new Set(models.filter(row => row.available).map(row => row.provider))] };
  }

  async function getAIConnection(options) {
    const empty = { status: 'standalone', providers: [], models: [], quota: null };
    try {
      const reply = await hostMessage('hello', 'ready', { version: 2 }, options && options.signal, 14000);
      if (!connectionStates.includes(reply.status)) return empty;
      if (!Array.isArray(reply.models) && ['signed-in', 'local-api'].includes(reply.status)) {
        return { ...empty, status: 'catalog-unavailable' };
      }
      return { status: reply.status, ...readCatalog(reply) };
    } catch {
      return empty;
    }
  }

  async function isAIAvailable(options) {
    const capability = await getAIConnection(options);
    return capability.providers.length > 0;
  }

  function remoteFailure(code, name) {
    const explanations = {
      coach_price_changed: '模型价格已变，请查看新价格再确认。',
      coach_request_completed: '相同请求已结算，可以查看当前余额。',
      coach_request_in_progress: '同一请求仍在处理，可以稍后使用原请求重试。',
      coach_request_conflict: '上次请求与当前选择不一致，请重新核对这一轮。',
      model_unavailable: '所选模型尚未启用。',
      model_disabled: '所选模型尚未启用。',
      insufficient_points: '剩余点数不足。',
      provider_unconfigured: '当前主机还没有配置 ' + name + ' 的 API 凭证。',
      provider_authentication_failed: name + ' 未接受主机的 API 凭证。',
      provider_access_denied: '主机凭证无权使用所选的 ' + name + ' 模型。',
      provider_request_rejected: name + ' 未能接受这轮请求。你可以继续使用本地练习。',
      provider_model_mismatch: name + ' 返回的型号与所选型号不同，本轮选卡未采用。',
      provider_timeout: '等候 ' + name + ' 的回应超时，可重新尝试本轮。',
      provider_rate_limited: name + ' 暂时达到请求限额。',
      rate_limited: '练习教练本期请求已达上限。',
      coach_quota_reached: '练习教练本期请求已达上限。',
      'sign-in-required': '请先登录 VFS Tracker，再使用站内在线教练。',
      provider_mismatch: '服务端未确认由所选模型完成选卡。',
      invalid_coach_decision: name + ' 返回的选择不在本轮候选中。',
      local_guidance_required: '这一轮适合直接使用本地练法。',
      timeout: '等待 ' + name + ' 超时。'
    };
    const explanation = typeof code === 'string' && Object.hasOwn(explanations, code) ? explanations[code] : name + ' 暂时不可用。';
    return explanation + '本轮显示本地规则。';
  }

  async function decideWithAI(state, options) {
    const p = plan(state, options);
    if (!p) return null;
    // The previous authenticated client requested Gemini without specifying a provider.
    const provider = options.provider === undefined ? 'gemini' : options.provider;
    const name = typeof provider === 'string' && Object.hasOwn(providerNames, provider) ? providerNames[provider] : null;
    const fallback = function (status, code, quota) {
      const local = makeResult(p, p.primary, p.mode === 'fixed' ? 'fixed' : 'rules', status);
      if (code) {
        local.statusLabel = remoteFailure(code, name || '在线模型');
        local.errorCode = code;
      }
      local.quota = readQuota(quota);
      return local;
    };
    if (!mayAsk(p) || options.consent !== true || !name) return fallback('local');
    if (options.signal && options.signal.aborted) return fallback('cancelled');
    const selectedModel = options.modelId !== undefined || options.expectedPoints !== undefined || options.requestId !== undefined;
    if (selectedModel && (!validKey(options.modelId) || !validCost(options.expectedPoints) || !isUUID(options.requestId))) {
      return fallback('invalid', 'provider_mismatch');
    }
    const selectedFields = selectedModel ? { modelId: options.modelId, expectedPoints: options.expectedPoints,
      requestId: options.requestId } : {};
    const payload = modelPayload(p, provider, selectedFields);
    try {
      const reply = typeof options.requestDecision === 'function'
        ? await options.requestDecision(payload, options.signal)
        : await hostMessage('request', 'response', payload, options.signal, 35000);
      if (options.signal && options.signal.aborted) return fallback('cancelled');
      if (!reply || reply.error || reply.success === false) return fallback('unavailable', reply?.error || 'unavailable', reply?.quota);
      if (reply.provider !== provider || !validApiModel(reply.model) ||
          (selectedModel && reply.modelId !== options.modelId)) {
        return fallback('invalid', 'provider_mismatch', reply.quota);
      }
      const selected = approved(p, reply.decision);
      if (!selected) return fallback('invalid', 'invalid_coach_decision', reply.quota);
      return { ...makeResult(p, selected, 'ai'), provider, model: reply.model, modelId: reply.modelId, quota: readQuota(reply.quota),
        sourceLabel: name + ' 在线选卡 · ' + reply.model };
    } catch (error) {
      return error?.message === 'cancelled' ? fallback('cancelled') : fallback('unavailable', error?.message || 'unavailable');
    }
  }

  function makeManualPrompt(state, options) {
    const p = plan(state, options);
    if (!mayAsk(p)) return null;
    const rows = p.modelChoices.map(function (item) {
      const d = detail(item, p.summary);
      return '- ' + item.action + ' / ' + item.cardId + '：' + d.title + '。' + d.instruction;
    });
    return [
      '请从下列候选中为本轮普通话嗓音练习选一个下一步。只回复 JSON，两个键为 action 与 cardId，值必须来自同一行。',
      'A/B 是用户两次录音的代号。偏好和用力感由用户报告。若有半音差，它只描述同一句目标字的相对基频；uncalibrated 表示未建立个人重测误差。',
      '尊重用户想保留的听感和普通话四声。不要判断身份、诊断嗓音或推断发声器官位置。',
      '本轮摘要：' + JSON.stringify({ trigger: p.trigger, summary: p.summary }), ...rows
    ].join('\n');
  }

  function applyManualDecision(state, json, options) {
    const p = plan(state, options);
    if (!mayAsk(p) || typeof json !== 'string' || json.length > 240) return null;
    try {
      const selected = approved(p, JSON.parse(json));
      return selected ? makeResult(p, selected, 'manual') : null;
    } catch {
      return null;
    }
  }


  function newRequestId() {
    if (!win.crypto?.getRandomValues) return null;
    if (win.crypto.randomUUID) return win.crypto.randomUUID();
    const bytes = win.crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  }

  async function requestFeedback(payload, signal) {
    if (payload.mode !== 'practice_feedback' ||
      (payload.source === 'listening' ? payload.audioConsent !== true || payload.provider !== 'gemini' || !payload.clips
        : payload.source !== 'measured' || payload.audioConsent !== false || Object.hasOwn(payload, 'clips'))) {
      return { error: 'invalid_feedback' };
    }
    try {
      const reply = await hostMessage('request', 'response', payload, signal, 35000);
      const quota = readQuota(reply?.quota);
      if (reply?.error) return { error: reply.error, quota };
      if (!reply || reply.provider !== payload.provider || reply.modelId !== payload.modelId || !validApiModel(reply.model)
          || reply.source !== payload.source || !reply.feedback ||
          !['observation', 'tryNext', 'check'].every(key => typeof reply.feedback[key] === 'string' &&
            reply.feedback[key].trim() && reply.feedback[key].length <= 800)) {
        return { error: 'invalid_feedback', quota };
      }
      return { model: reply.model, provider: reply.provider, source: reply.source, feedback: reply.feedback, quota };
    } catch (error) {
      return { error: error?.message === 'timeout' ? 'timeout' : 'unavailable' };
    }
  }

  win.VFSCoach = Object.freeze({
    newRequestId, requestFeedback,
    initialCardId: 'anchor-ab', getCards, getAvailableActions, decide, decideWithAI,
    getAIConnection, isAIAvailable, makeManualPrompt, applyManualDecision
  });
})(window);
