/* Sound feedback uses only the two reviewed intervals. Microphone audio stays in the page until explicitly sent. */
(function (win) {
  'use strict';

  function validInterval(take) {
    return take?.confirmed && Number.isFinite(take.start) && Number.isFinite(take.end)
      && take.start >= 0 && take.end > take.start && take.end <= take.buffer.duration + 1e-7;
  }

  function samples(take) {
    const rate = take.buffer.sampleRate;
    const channel = take.buffer.getChannelData(0);
    return channel.subarray(Math.ceil(take.start * rate), Math.min(channel.length, Math.floor(take.end * rate)));
  }

  // Relative digital level in the selected interval, using the same channel as pitch analysis.
  function rmsDb(take) {
    const x = samples(take);
    if (x.length < 0.08 * take.buffer.sampleRate) return null;
    let energy = 0;
    let clipped = 0;
    for (const v of x) {
      if (!Number.isFinite(v)) return null;
      energy += v * v;
      if (Math.abs(v) >= 0.995) clipped++;
    }
    const db = 10 * Math.log10(energy / x.length);
    return db > -70 && clipped / x.length < 0.003 ? db : null;
  }

  function measurements(pair, pitchDeltaSt) {
    const a = rmsDb(pair.A);
    const b = rmsDb(pair.B);
    const round = value => Math.round(value * 10) / 10;
    const level = a !== null && b !== null ? round(a - b) : null;
    return { levelDeltaDb: level !== null && Math.abs(level) <= 60 ? level : null,
      pitchDeltaSt: Number.isFinite(pitchDeltaSt) && Math.abs(pitchDeltaSt) <= 24 ? round(pitchDeltaSt) : null };
  }

  function clipAllowed(take) {
    const length = Math.floor(samples(take).length * 16000 / take.buffer.sampleRate);
    return length >= 1280 && length <= 48000 && take.end - take.start <= 3.00000001;
  }

  // Average only samples within the selected interval while converting to 16 kHz mono PCM16.
  function encodeClip(take) {
    if (!validInterval(take) || !clipAllowed(take)) throw Error('选择 0.08 至 3 秒的片段后再回听确认。');
    const x = samples(take), scale = take.buffer.sampleRate / 16000;
    const size = Math.floor(x.length / scale);
    const bytes = new Uint8Array(44 + size * 2);
    const view = new DataView(bytes.buffer);
    function tag(at, word) {
      for (let i = 0; i < word.length; i++) bytes[at + i] = word.charCodeAt(i);
    }
    tag(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); tag(8, 'WAVE'); tag(12, 'fmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true);
    view.setUint16(34, 16, true); tag(36, 'data'); view.setUint32(40, size * 2, true);
    for (let i = 0; i < size; i++) {
      const from = Math.floor(i * scale), to = Math.min(x.length, Math.max(from + 1, Math.floor((i + 1) * scale)));
      let sum = 0;
      for (let t = from; t < to; t++) sum += x[t];
      const value = Math.max(-1, Math.min(1, sum / (to - from)));
      view.setInt16(44 + 2 * i, Math.round(value * (value < 0 ? 32768 : 32767)), true);
    }
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return win.btoa(binary);
  }

  async function loadExample(ac) {
    const demo = win.VFSListeningDemo;
    if (!demo) throw Error('此版本没有附带普通话示例。');
    const pair = {};
    await Promise.all(['A', 'B'].map(async key => {
      const take = demo.takes[key], encoded = take.src.split(',')[1];
      const binary = win.atob(encoded), bytes = Uint8Array.from(binary, c => c.charCodeAt(0));
      const buffer = await ac.decodeAudioData(bytes.buffer);
      pair[key] = { buffer, start: take.start, end: take.end, confirmed: true };
      if (!validInterval(pair[key])) throw Error('普通话示例的标记与录音不匹配。');
    }));
    return pair;
  }

  function createPanel({ element, button, render, audio, play, snapshot, refresh, balance, selectModel, isCoachBusy }) {
    let opened = false, useExample = false, example = null, loading = false;
    let source = 'measured', goal = 'clarity', consent = false, response = null, note = '';
    let ticket = null, pending = null, revision = 0;

    function invalidate() {
      revision++;
      if (pending) balance(null);
      pending?.abort();
      pending = null;
      consent = false;
      ticket = null;
      response = null;
      note = '';
      loading = false;
    }

    function pairData() {
      const s = snapshot();
      const pair = useExample ? example : s.pair;
      if (!pair || !validInterval(pair.A) || !validInterval(pair.B)) return null;
      const target = useExample ? 'ni3' : s.target;
      if (!target) return null;
      return { pair, target, word: useExample ? '你' : s.word, metrics: measurements(pair, useExample ? null : s.pitchDeltaSt) };
    }

    async function toggleExample() {
      invalidate();
      if (useExample) {
        useExample = false;
      } else {
        const version = revision;
        loading = true;
        render();
        try {
          const loaded = example || await loadExample(audio());
          if (version !== revision) return;
          example = loaded;
          useExample = true;
          goal = 'clarity';
          source = 'measured';
        } catch (err) {
          if (version !== revision) return;
          note = err.message;
        } finally {
          if (version === revision) loading = false;
        }
      }
      render();
    }

    function choice(label, items, value, set) {
      const wrap = element('label', 'field', label);
      const select = element('select');
      for (const [id, text] of items) {
        const opt = element('option', '', text); opt.value = id; select.append(opt);
      }
      select.value = value;
      select.disabled = Boolean(pending);
      select.onchange = () => { invalidate(); set(select.value); render(); };
      wrap.append(select);
      return wrap;
    }

    function recallSaved() {
      const row = win.VFSListeningDemo?.feedback?.[source === 'measured' ? 'grounded' : 'listening'];
      if (!useExample || !row) return;
      invalidate();
      response = { feedback: row, model: row.model || 'gemini-4-hydrogen', source, saved: true };
      render();
    }

    function allowed(data, row, connectedQuota) {
      if (!data || !row?.available || !row.multiplier || isCoachBusy() || pending || loading || response && !response.saved) return false;
      if (connectedQuota && connectedQuota.remaining < row.multiplier && !ticket?.uncertain) return false;
      if (source === 'measured') return Object.values(data.metrics).some(value => value !== null);
      return consent && row.provider === 'gemini' && clipAllowed(data.pair.A) && clipAllowed(data.pair.B);
    }

    async function ask() {
      const s = snapshot(), row = s.row, data = pairData();
      if (!allowed(data, row, s.connection.quota)) return;
      const work = revision;
      const controller = new AbortController();
      const quoteKey = row.id + ':' + row.multiplier;
      if (!ticket || ticket.quoteKey !== quoteKey) ticket = { id: win.VFSCoach.newRequestId(), quoteKey, uncertain: false };
      if (!ticket.id) { note = '浏览器无法建立安全请求编号。'; render(); return; }
      pending = controller;
      const body = { mode: 'practice_feedback', provider: row.provider, modelId: row.id, expectedPoints: row.multiplier,
        requestId: ticket.id, source, goal, target: data.target, preference: useExample ? 'unsure' : s.preference,
        effort: useExample ? 'unknown' : s.effort, metrics: data.metrics, audioConsent: source === 'listening' };
      consent = false;
      response = null;
      note = '';
      render();
      try {
        if (source === 'listening') body.clips = { A: encodeClip(data.pair.A), B: encodeClip(data.pair.B) };
        const reply = await win.VFSCoach.requestFeedback(body, controller.signal);
        if (work !== revision) return;
        balance(reply.quota || null);
        if (reply.error) {
          const reasons = {
            coach_price_changed: '点数报价已变，请按新价格重新确认。', coach_quota_reached: '余额不足，未取得点评。',
            provider_authentication_failed: '模型服务拒绝了当前凭据。', provider_unconfigured: '当前主机未配置所选模型。',
            provider_rate_limited: '模型服务暂时达到限额。', model_disabled: '所选模型已停用。',
            coach_request_completed: '服务端已经结算这次请求。', coach_request_in_progress: '这次请求仍在处理。',
            timeout: '等候点评超时，可按原请求重试。', invalid_feedback: '本轮模型点评未通过校验。'
          };
          note = reasons[reply.error] || '本轮未取得有效点评，可稍后重试。';
          ticket.uncertain = ['timeout', 'unavailable', 'coach_request_in_progress'].includes(reply.error);
          if (['coach_price_changed','model_disabled','provider_unconfigured'].includes(reply.error)) {
            ticket = null;
            await refresh();
          }
        } else response = reply;
      } catch {
        if (work === revision) note = '短片段编码或传输失败，请重新回听后重试。';
      } finally {
        if (pending === controller) { pending = null; render(); }
      }
    }

    function drawResponse(panel) {
      if (!response) return;
      const result = element('section', 'coach-card');
      const label = response.saved ? '已保存的 Gemini 实验 · 合成普通话 · 0 点' :
        (useExample ? '合成普通话 · ' : '') + (response.source === 'listening' ? '模型听评' : '依据实测的点评');
      const stamp = element('p', 'eyebrow', label + ' · ' + response.model);
      stamp.dataset.testid = 'feedback-source';
      result.append(stamp);
      if (response.saved && response.source === 'listening') {
        result.append(element('p', 'notice', '这份历史听评把 A、B 的方向判反了。可回听「你」并对照上方实测。'));
      }
      for (const [key, title] of [['observation',response.source === 'measured' ? '这两遍测到了什么' : '这次听起来怎么样'],['tryNext','下一遍试一件事'],['check','怎么回听验证']]) {
        const p = element('p', '', response.feedback[key]);
        if (key === 'observation') p.dataset.testid = 'feedback-observation';
        result.append(element('h4', '', title), p);
      }
      panel.append(result);
    }

    function draw() {
      const panel = element('section', 'panel');
      const open = button(opened ? '收起声音点评' : '点评这一遍', () => {
        opened = !opened;
        if (!opened) invalidate();
        render();
      }, 'secondary');
      open.setAttribute('aria-expanded', String(opened));
      const entry = element('div', 'control-row');
      const badge = element('span', 'release-badge', 'Pre-Release');
      badge.id = 'sound-feedback-status';
      open.setAttribute('aria-describedby', badge.id);
      entry.append(open, badge);
      panel.append(entry);
      if (!opened) return panel;

      const s = snapshot(), row = s.row, data = pairData();
      const exampleButton = button(loading ? '正在载入示例…' : useExample ? '返回我的录音' : '试听普通话示例', toggleExample);
      exampleButton.disabled = loading || Boolean(pending);
      panel.append(exampleButton);
      if (useExample) panel.append(element('p', 'muted', '合成普通话「我把地图递给你」· 比较句尾「你」的已标记片段。'));
      if (!data) {
        panel.append(element('p', 'muted', '先圈定并回听确认 A、B 的同一个字，或试听普通话示例。'));
        if (note) panel.append(element('p', 'notice', note));
        return panel;
      }
      const replay = element('div', 'control-row');
      for (const key of ['A', 'B']) {
        if (useExample) replay.append(button('播放示例 ' + key + ' 整句', () => play(data.pair[key], true)));
        const b = button('回听 ' + key + '「' + data.word + '」', () => play(data.pair[key], false));
        b.dataset.testid = 'feedback-replay-' + key;
        replay.append(b);
      }
      panel.append(replay);
      const metrics = [];
      if (data.metrics.levelDeltaDb !== null) {
        const db = data.metrics.levelDeltaDb;
        metrics.push('圈定片段的录音电平：A ' + (db === 0 ? '与 B 相近' : '比 B ' + (db < 0 ? '低 ' : '高 ') + Math.abs(db).toFixed(1) + ' dB'));
      }
      if (data.metrics.pitchDeltaSt !== null) metrics.push('基频中位数：A 减 B 为 ' + data.metrics.pitchDeltaSt.toFixed(1) + ' 半音');
      panel.append(element('p', 'metric', metrics.length ? metrics.join('。') + '。' : '片段质量不足以比较录音电平或音高。'));
      if (!useExample && data.metrics.levelDeltaDb !== null) panel.append(element('p', 'muted', '比较录音电平时，尽量使用相同设备、麦距和增益。'));
      panel.append(choice('点评目标', [['clarity','目标字是否清楚'], ['brightness','音色是否接近我想要的明亮感'], ['naturalness','听起来是否自然']], goal,
        v => { goal = v; }), choice('点评依据', [['measured','声学测量摘要'], ['listening','Gemini 听两个圈定片段 · Pre-Release']], source, v => { source = v; }));
      if (useExample && goal === 'clarity') {
        const saved = button('查看已保存的示例点评', recallSaved);
        saved.disabled = Boolean(pending);
        panel.append(saved);
      }
      if (source === 'listening') {
        panel.append(element('p', 'muted', '听评是模型对片段的印象，可用上方实测和回听核对。'));
        if (row?.provider !== 'gemini') {
          const gemini = s.connection.models.find(m => m.provider === 'gemini' && m.available);
          if (gemini) panel.append(button('使用 ' + gemini.label + ' 听评', () => selectModel(gemini.id)));
          else panel.append(element('p', 'muted', '真实听评需要已配置的 Gemini。'));
        }
        const fit = clipAllowed(data.pair.A) && clipAllowed(data.pair.B);
        if (!fit) panel.append(element('p', 'notice', '请将每个已确认片段圈在 0.08 至 3 秒之间。'));
        const label = element('label', 'field');
        const check = element('input');
        check.type = 'checkbox'; check.checked = consent;
        check.disabled = !fit || !row?.available || row.provider !== 'gemini' || Boolean(pending);
        check.onchange = () => { consent = check.checked; render(); };
        label.append(check, document.createTextNode('同意仅发送这两个已确认片段给 Gemini'));
        panel.append(label);
      } else panel.append(element('p', 'muted', '只发送所选目标、相对测量和本轮自评，录音留在设备上。'));
      if (row) {
        const name = source === 'measured' ? '同意发送测量摘要' : '同意发送 A/B 圈定片段';
        panel.append(element('p', 'muted', '当前模型：' + row.label + (s.connection.status === 'local-api' ?
          '。本机调用使用自己的凭证，站内不扣点。' : '。')));
        const askButton = button(pending ? '正在点评…' : name + '（' + (row.multiplier ?? '?') + ' 点）', ask, 'primary');
        askButton.disabled = !allowed(data, row, s.connection.quota);
        panel.append(askButton);
      } else if (source === 'measured') panel.append(element('p', 'muted', '连接模型后可获取本轮新点评。'));
      if (note) panel.append(element('p', 'notice', note));
      drawResponse(panel);
      return panel;
    }

    return { draw, invalidate, ownPair() { useExample = false; invalidate(); }, get busy() { return Boolean(pending); } };
  }

  win.VFSFeedback = Object.freeze({ createPanel, measurements, encodeClip });
})(window);
