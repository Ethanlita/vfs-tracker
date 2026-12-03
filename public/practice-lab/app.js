(function () {
  'use strict';

  const host = document.getElementById('practice');
  const coach = window.VFSCoach;
  const pitch = window.VFSPitch;
  if (!host || !coach || !pitch) return;

  let context;
  let playing;
  let recording;
  let pendingMicrophone = null;
  let card = 'anchor-ab';
  let rounds = 0;
  let pairCounted = false;
  let takes = {};
  let reference = null;
  let preference = 'unsure';
  let goalFit = 'unsure';
  let effort = 'unknown';
  let mode = 'adaptive';
  let connection = { status: 'checking', providers: [], models: [], quota: null };
  let selectedModel = null;
  const submissions = new Map();
  let connectionVersion = 0;
  let activeModelRequest = null;
  let message = '';
  let result = null;
  let decisionState = null;
  let trigger = 'round-complete';
  let decisionVersion = 0;
  const takeVersion = { A: 0, B: 0 };
  const feedbackPanel = window.VFSFeedback?.createPanel({
    element, button, render, audio, play, refresh: checkConnection, selectModel: chooseModel,
    isCoachBusy: () => Boolean(activeModelRequest || pendingMicrophone || recording),
    balance: quota => { connectionVersion++; connection.quota = quota; },
    snapshot: () => {
      const compared = pitch.compareTokens(measure('A'), measure('B'));
      return {
        pair: !usesDemo() && material(card) && takes.A?.targetMaterial === material(card) && takes.B?.targetMaterial === material(card) ? takes : null,
        target: card === 'transfer-read' ? 'address-di4' : material(card) ? 'di4' : null,
        word: card === 'transfer-read' ? '地' : '递', preference, effort,
        row: connection.models.find(row => row.id === selectedModel), connection,
        pitchDeltaSt: compared?.ok ? -compared.deltaSemitones : null
      };
    },
  });


  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(label, action, style = 'secondary') {
    const node = element('button', style, label);
    node.type = 'button';
    node.onclick = action;
    return node;
  }

  function field(title, options, value, update) {
    const label = element('label', 'field', title);
    const select = element('select');
    for (const [key, text] of options) {
      const option = element('option', '', text);
      option.value = key;
      select.append(option);
    }
    select.value = value;
    select.onchange = () => {
      invalidateDecision();
      update(select.value);
      render();
    };
    label.append(select);
    return label;
  }

  function invalidateDecision() {
    feedbackPanel?.invalidate();
    if (activeModelRequest) {
      connectionVersion++;
      connection.quota = null;
    }
    activeModelRequest?.controller.abort();
    activeModelRequest = null;
    decisionVersion++;
    result = null;
    decisionState = null;
  }

  function notice(text) {
    message = text;
    const node = host.querySelector('[role=status]');
    if (node) node.textContent = text;
  }

  function audio() {
    const Audio = window.AudioContext || window.webkitAudioContext;
    if (!Audio) throw Error('浏览器未提供音频播放。');
    if (!context || context.state === 'closed') context = new Audio();
    return context;
  }

  function stopPlayback() {
    if (!playing) return;
    const source = playing;
    playing = null;
    source.onended = null;
    try { source.stop(); } catch { /* 音源可能已经结束。 */ }
  }

  async function play(take, whole, reviewed) {
    if (!take) return;
    try {
      stopPlayback();
      const ac = audio();
      await ac.resume();
      const source = ac.createBufferSource();
      source.buffer = take.buffer;
      source.connect(ac.destination);
      playing = source;
      const start = whole ? 0 : take.start;
      const end = whole ? take.buffer.duration : take.end;
      source.onended = () => {
        if (playing !== source) return;
        playing = null;
        if (reviewed && take.start === start && take.end === end) reviewed();
      };
      source.start(0, start, end - start);
    } catch (error) {
      notice(error.message);
    }
  }

  function material(id) {
    if (id === 'transfer-read') return 'address/di4';
    if (id === 'transfer-free' || id === 'rest') return null;
    return 'map/di4';
  }

  function activeCard() {
    return coach.getCards().find(item => item.id === card);
  }

  function measure(key) {
    const take = takes[key];
    const id = material(card);
    return take && id && take.targetMaterial === id ? pitch.measureToken(take.analysis, {
      id, start: take.start, end: take.end, confirmed: take.confirmed
    }) : null;
  }

  function setTake(key, buffer, interval) {
    if (buffer.duration > 35 || buffer.duration < 0.18) throw Error('请使用 0.18 至 35 秒的短录音。');
    feedbackPanel?.ownPair();
    const demo = Boolean(interval);
    takes[key] = {
      buffer, targetMaterial: material(card), analysis: pitch.analyzePitch(buffer.getChannelData(0), buffer.sampleRate),
      start: demo ? interval[0] : 0, end: demo ? interval[1] : buffer.duration,
      demo, marked: demo, reviewed: false, confirmed: false
    };
    pairCounted = false;
    invalidateDecision();
    message = demo ? '合成示例只演示音高与操作。' : '已载入，请圈出目标字，再回听确认。';
  }

  async function loadAudio(key, file, version) {
    if (!file) return;
    if (version === undefined) version = ++takeVersion[key];
    try {
      if (file.size > 12 * 1024 * 1024) throw Error('请使用 12 MB 以下的短音频。');
      const buffer = await audio().decodeAudioData(await file.arrayBuffer());
      if (version !== takeVersion[key]) return;
      setTake(key, buffer);
      render();
    } catch (error) {
      if (version === takeVersion[key]) notice('音频未载入。' + error.message);
    }
  }

  function releaseStream(stream) {
    stream?.getTracks().forEach(track => track.stop());
  }

  function cancelRecording() {
    pendingMicrophone = null;
    if (!recording) return;
    const session = recording;
    recording = null;
    clearTimeout(session.timer);
    if (session.recorder.state !== 'inactive') session.recorder.stop();
    releaseStream(session.stream);
  }

  async function record(key) {
    if (recording) {
      if (recording.key === key && recording.recorder.state === 'recording') recording.recorder.stop();
      return;
    }
    if (pendingMicrophone !== null) return;
    stopPlayback();
    const version = ++takeVersion[key];
    const request = { key, version };
    pendingMicrophone = request;
    let stream;
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
        throw Error('当前页面无法使用麦克风，可以导入录音。');
      }
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (pendingMicrophone !== request || takeVersion[key] !== version) {
        releaseStream(stream);
        return;
      }
      const recorder = new window.MediaRecorder(stream);
      const session = { key, recorder, stream, timer: null };
      const parts = [];
      recording = session;
      recorder.ondataavailable = event => { if (event.data.size) parts.push(event.data); };
      recorder.onstop = async () => {
        clearTimeout(session.timer);
        releaseStream(stream);
        if (recording !== session) return;
        recording = null;
        render();
        if (takeVersion[key] === version) await loadAudio(key, new Blob(parts, { type: recorder.mimeType }), version);
      };
      recorder.start();
      session.timer = setTimeout(() => {
        if (recorder.state === 'recording') recorder.stop();
      }, 30000);
      message = '正在录音，读完点停止。';
    } catch (error) {
      releaseStream(stream);
      if (pendingMicrophone === request) {
        cancelRecording();
        message = error.message;
      }
    } finally {
      if (pendingMicrophone === request) pendingMicrophone = null;
      render();
    }
  }

  function clearPair() {
    feedbackPanel?.ownPair();
    submissions.clear();
    takeVersion.A++;
    takeVersion.B++;
    invalidateDecision();
    stopPlayback();
    cancelRecording();
    takes = {};
    preference = 'unsure';
    goalFit = 'unsure';
    effort = 'unknown';
    pairCounted = false;
  }

  function pause(reason) {
    clearPair();
    reference = null;
    card = 'rest';
    message = reason;
  }

  function demoPair() {
    let ac;
    try { ac = audio(); } catch (error) { notice(error.message); return; }
    clearPair();
    for (const [key, fundamental] of [['A', 180], ['B', 202]]) {
      const rate = 16000;
      const buffer = ac.createBuffer(1, rate * 2, rate);
      const samples = buffer.getChannelData(0);
      let phase = 0;
      for (let i = 0; i < samples.length; i++) {
        const time = i / rate;
        const target = time >= 0.72 && time < 1.28;
        const hz = fundamental + (target ? 20 - (time - 0.72) * 65 : 0);
        phase += 2 * Math.PI * hz / rate;
        const local = (time + 0.03) % 0.5;
        const envelope = target ? 1 : Math.min(1, local * 20, (0.5 - local) * 20);
        samples[i] = 0.14 * envelope * Math.min(1, 20 * time, 20 * (2 - time))
          * (Math.sin(phase) + 0.3 * Math.sin(2 * phase));
      }
      setTake(key, buffer, [0.76, 1.23]);
    }
    message = '两段均为合成音，可回听示例区间并确认。个人练习请录入自己的两遍声音。';
    render();
  }

  function usesDemo() {
    return Boolean(takes.A?.demo || takes.B?.demo);
  }

  function state() {
    const a = measure('A');
    const b = measure('B');
    const sameSource = takes.A?.demo === takes.B?.demo;
    const comparison = sameSource && a && b ? pitch.compareTokens(a, b) : null;
    const data = {
      // A synthetic pair can illustrate a completed round locally without recording any personal progress.
      cardId: card, completedRounds: usesDemo() ? 1 : rounds,
      quality: comparison?.ok ? 'ok' : material(card) ? 'insufficient' : 'unknown',
      effort, preference, goalFit, intent: 'continue'
    };
    if (comparison?.ok && !usesDemo()) {
      data.evidence = {
        targetId: 'di4', clips: ['A', 'B'],
        pitchDirection: 'uncalibrated', deltaSt: comparison.deltaSemitones
      };
    }
    return data;
  }

  function evaluate(why) {
    if (takes.A && takes.B && takes.A.demo !== takes.B.demo) {
      notice('请用两段自己的录音或一对示例完成本轮。'); return;
    }
    if (!takes.A || !takes.B) {
      notice('先完成或导入 A 和 B。'); return;
    }
    trigger = why;
    if (why === 'round-complete' && !pairCounted && !usesDemo()) {
      rounds++;
      pairCounted = true;
    }
    invalidateDecision();
    decisionState = state();
    result = coach.decide(decisionState, { trigger, mode });
    render();
  }

  function submissionKey(row) {
    return JSON.stringify([row.id, row.multiplier, takeVersion.A, takeVersion.B, takes.A?.start, takes.A?.end,
      takes.B?.start, takes.B?.end, trigger, decisionState]);
  }

  function canSpend(row) {
    return row?.available === true && (!connection.quota || connection.quota.remaining >= row.multiplier);
  }

  // A new model, quote or assessment requires a new consent. Retrying the same submission uses the original UUID.
  async function askSelected() {
    const row = connection.models.find(item => item.id === selectedModel);
    if (!decisionState || activeModelRequest || feedbackPanel?.busy || mode !== 'adaptive' || usesDemo() || !row) return;
    const key = submissionKey(row);
    let submission = submissions.get(key);
    if (submission?.settled || (!canSpend(row) && !submission?.uncertain) || !row.available) return;
    if (!submission) {
      const id = coach.newRequestId();
      if (!id) { notice('当前浏览器无法建立可靠的提交编号，可以继续使用本地规则。'); return; }
      submission = { id, uncertain: false, settled: false };
      submissions.set(key, submission);
    }
    const version = decisionVersion;
    const controller = new AbortController();
    activeModelRequest = { controller, id: row.id };
    render();
    try {
      const next = await coach.decideWithAI(decisionState, { trigger, mode, provider: row.provider, modelId: row.id,
        expectedPoints: row.multiplier, requestId: submission.id, consent: true, signal: controller.signal });
      if (decisionVersion !== version || controller.signal.aborted || !next) return;
      result = next;
      submission.settled = next.source === 'ai' || next.errorCode === 'coach_request_completed';
      if (submission.settled) submission.result = next;
      submission.uncertain = ['timeout', 'unavailable', 'coach_request_in_progress'].includes(next.errorCode);
      // A lost response may have charged the account. Only the server supplies the new balance.
      connectionVersion++;
      connection.quota = next.quota || null;
      if (['coach_price_changed', 'model_disabled', 'model_unavailable', 'provider_unconfigured'].includes(next.errorCode)) {
        connection.models = [];
        await checkConnection();
      }
    } finally {
      if (activeModelRequest?.controller === controller) {
        activeModelRequest = null;
        render();
      }
    }
  }

  async function checkConnection() {
    const version = ++connectionVersion;
    const next = await coach.getAIConnection();
    if (version !== connectionVersion) return;
    connection = next;
    const retained = next.models.find(row => row.id === selectedModel);
    if (!retained) {
      const preferred = next.models.find(row => row.id === next.defaultModelId && row.available);
      selectedModel = (preferred || next.models.find(row => row.available) || next.models[0])?.id || null;
    }
    // A handshake contains no practice data. Keep the focused recording controls intact.
    for (const status of host.querySelectorAll('[data-coach-connection]')) status.textContent = connectionText();
    if (!recording && !pendingMicrophone && !activeModelRequest) render();
  }

  function connectionText() {
    const texts = {
      checking: '正在检查在线教练入口…',
      'signed-in': '已登录。目录中的模型可按轮选择，服务端返回结果时显示实际模型名。',
      'local-api': '本机入口使用配置的 API 凭证，账号点数与 API 用量分开显示。',
      'catalog-unavailable': '当前入口尚未提供模型目录和价格。可继续使用本地规则，或稍后重新读取。',
      'sign-in-required': '登录 VFS Tracker 后可请求站内模型；也可以在自己的 Claude 对话中手动选卡。',
      unconfigured: '本机教练入口尚未配置 API 凭证，可以使用本地规则或手动选卡。',
      offline: '当前离线，可以继续录音并使用本地规则。',
      standalone: '此独立预览使用本地规则。自动请求 Claude 需要已配置 API 的站内或本机教练入口。'
    };
    return texts[connection.status] || texts.standalone;
  }

  function connectionMessage() {
    const p = element('p', 'muted', connectionText());
    p.setAttribute('data-coach-connection', '');
    return p;
  }

  function unavailableReason(row) {
    if (row.reason === 'provider_unconfigured') return '站点尚未配置此供应商的凭据';
    if (row.reason === 'provider_access_denied') return '站点暂时无法读取此供应商的凭据';
    if (row.reason === 'provider_unavailable') return '配置服务暂不可用';
    if (row.reason === 'model_disabled') return '管理员已停用';
    if (row.reason === 'unverified') return '模型名称尚未核实';
    if (row.reason === 'unknown-cost') return '点数未知';
    return '未启用';
  }

  function chooseModel(id) {
    if (selectedModel !== id) feedbackPanel?.invalidate();
    selectedModel = id;
    const chosen = connection.models.find(row => row.id === selectedModel);
    if (decisionState && chosen) {
      result = submissions.get(submissionKey(chosen))?.result || coach.decide(decisionState, { trigger, mode });
    }
    render();
  }

  function drawModelChoice() {
    const group = element('section', '');
    group.append(connectionMessage());
    if (!connection.models.length) {
      if (connection.status === 'catalog-unavailable') group.append(button('重新读取模型和额度', checkConnection));
      return group;
    }
    const label = element('label', 'field');
    const title = element('span', 'control-row', '在线教练模型');
    title.append(element('span', 'release-badge', 'Pre-Release'));
    label.append(title);
    const select = element('select');
    select.disabled = Boolean(activeModelRequest || feedbackPanel?.busy);
    for (const row of connection.models) {
      const price = row.multiplier === null ? '点数未知' : row.multiplier + ' 点';
      const option = element('option', '', row.label + ' · ' + price + (row.available ? '' : ' · ' + unavailableReason(row)));
      option.value = row.id;
      option.disabled = !row.available;
      select.append(option);
    }
    select.value = selectedModel || '';
    select.onchange = () => chooseModel(select.value);
    label.append(select);
    group.append(label);
    if (connection.verifiedAt) group.append(element('p', 'muted', '目录核对日期 ' + connection.verifiedAt + '。模型访问权限由实际请求确认。'));
    const row = connection.models.find(entry => entry.id === selectedModel);
    if (row) {
      const note = row.multiplier === null ? '本轮点数未知' : '本轮需 ' + row.multiplier + ' 点';
      group.append(element('p', 'metric', note + (row.modelId ? ' · ' + row.modelId : '')));
      if (!row.available) group.append(element('p', 'muted', unavailableReason(row)));
    }
    const q = connection.quota;
    group.append(element('p', 'muted', q ? '剩余 ' + q.remaining + ' / ' + q.limit + ' 点 · 已用及暂占 ' + q.used + ' 点'
      : '剩余额度未知'));
    if (connection.status === 'local-api') group.append(element('p', 'muted', '显示的是站内点数费率。本机试用的 API 用量由本机凭证承担，站内账号不扣点。'));
    if (q?.nextResetAt) {
      const formatted = new Date(q.nextResetAt).toLocaleString('zh-CN');
      group.append(element('p', 'muted', '预计最早释放点数：' + formatted));
    }
    if (row?.available && q && q.remaining < row.multiplier) group.append(element('p', 'notice', '剩余点数不足。'));
    const refresh = button('刷新模型和额度', checkConnection);
    refresh.disabled = Boolean(activeModelRequest);
    group.append(refresh);
    return group;
  }

  function go(destination) {
    if (destination.cardId === 'rest') {
      pause(destination.instruction);
      render();
      return;
    }
    const chosen = takes[preference];
    if (chosen && !chosen.demo) {
      reference = { take: chosen, label: preference, material: material(card), from: activeCard().title };
    }
    const carry = reference && reference.material && reference.material === material(destination.cardId);
    clearPair();
    card = destination.cardId;
    if (carry) takes.A = reference.take;
    message = carry ? '已将上次偏好的一遍保留为本轮 A，请录制 B。' : destination.instruction;
    render();
  }

  function pitchPlot(take, word) {
    const width = 360, height = 124, left = 35;
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', '目标字「' + word + '」的基频曲线，断线表示缺测');
    svg.style.width = '100%';
    svg.style.maxHeight = '8rem';
    function shape(tag, attributes, label) {
      const node = document.createElementNS(svgNS, tag);
      for (const [k, v] of Object.entries(attributes)) node.setAttribute(k, String(v));
      if (label !== undefined) node.textContent = label;
      svg.append(node);
    }
    const y = hz => 108 - 100 * Math.log2(hz / 60) / Math.log2(650 / 60);
    for (const hz of [100, 200, 400]) {
      shape('line', { x1: left, x2: width - 6, y1: y(hz), y2: y(hz), stroke: '#dedce7' });
      shape('text', { x: 1, y: y(hz) + 3, 'font-size': 11, fill: '#625e72' }, hz);
    }
    let path = '', move = true;
    for (const frame of take.analysis.frames) {
      if (frame.start < take.start || frame.end > take.end) continue;
      if (!Number.isFinite(frame.hz)) { move = true; continue; }
      const x = left + (width - left - 6) * (frame.t - take.start) / (take.end - take.start);
      path += (move ? 'M' : 'L') + x.toFixed(1) + ' ' + y(frame.hz).toFixed(1) + ' ';
      move = false;
    }
    shape('path', { d: path, stroke: '#5538b7', 'stroke-width': 3, fill: 'none', 'stroke-linecap': 'round' });
    return svg;
  }

  function drawTake(key) {
    const section = element('section', 'take-card');
    const take = takes[key];
    section.append(element('h3', 'take-title', '录音 ' + key));
    const controls = element('div', 'control-row');
    const recordButton = button(recording?.key === key ? '停止录音' : '录制 ' + key, () => record(key), 'primary');
    recordButton.disabled = Boolean(recording && recording.key !== key);
    const upload = element('label', 'upload-label', '导入音频');
    const input = element('input');
    input.type = 'file';
    input.accept = 'audio/*';
    input.onchange = () => loadAudio(key, input.files[0]);
    upload.append(input);
    controls.append(recordButton, upload);
    section.append(controls);
    if (!take) return section;

    section.append(button('播放整段', () => play(take, true)));
    if (!material(card)) return section;

    const caption = element('p', 'muted');
    const confirm = button('确认目标区间', () => {
      if (!take.marked || !take.reviewed || takes[key] !== take) return;
      take.confirmed = true;
      invalidateDecision();
      render();
    });
    function describe() {
      const status = take.confirmed ? '已确认' : take.marked ? '待回听确认' : '待圈定目标字';
      return status + ' · ' + take.start.toFixed(2) + ' 至 ' + take.end.toFixed(2) + ' 秒';
    }
    for (const [edge, name] of [['start', '起点'], ['end', '终点']]) {
      const label = element('label', 'field', name);
      const slider = element('input');
      slider.type = 'range';
      slider.min = 0;
      slider.max = take.buffer.duration;
      slider.step = 0.01;
      slider.value = take[edge];
      slider.oninput = () => {
        const v = Number(slider.value);
        take[edge] = edge === 'start'
          ? Math.max(0, Math.min(take.end - 0.02, v))
          : Math.min(take.buffer.duration, Math.max(take.start + 0.02, v));
        slider.value = take[edge];
        take.marked = take.start > 0.005 || take.end < take.buffer.duration - 0.005;
        take.reviewed = false;
        take.confirmed = false;
        confirm.disabled = true;
        invalidateDecision();
        caption.textContent = describe();
      };
      slider.onchange = render;
      label.append(slider);
      section.append(label);
    }
    caption.textContent = describe();
    confirm.disabled = !take.marked || !take.reviewed || take.confirmed;
    const listen = button('回听区间', () => play(take, false, () => {
      if (takes[key] !== take || !take.marked) return;
      take.reviewed = true;
      render();
    }));
    section.append(caption, listen, confirm);
    const measurement = measure(key);
    if (measurement?.ok) {
      const word = card === 'transfer-read' ? '地' : '递';
      section.append(button('回听「' + word + '」', () => play(take, false)), pitchPlot(take, word));
      const prefix = take.demo ? '合成示例 · ' : '';
      section.append(element('p', 'metric', prefix + measurement.pitchHz.toFixed(0)
        + ' Hz · 有效覆盖 ' + Math.round(100 * measurement.coverage) + '%'));
    } else if (take.confirmed) {
      section.append(element('p', 'muted', '这段的音高依据不足，可回听或重录。'));
    }
    return section;
  }

  function drawResult() {
    if (!result) return;
    const panel = element('section', 'panel coach-card');
    const source = usesDemo() ? '合成示例 · ' + result.sourceLabel : result.sourceLabel;
    panel.append(element('p', 'eyebrow', source), element('h2', '', result.title),
      element('p', '', result.reason), element('p', '', result.instruction));
    if (result.evidenceNote) panel.append(element('p', '', result.evidenceNote));
    if (result.statusLabel) panel.append(element('p', 'muted', result.statusLabel));
    panel.append(button('开始这项练习', () => go(result), 'primary'));
    if (result.alternatives?.length) {
      const choices = element('div', 'control-row');
      for (const alternative of result.alternatives) {
        choices.append(button(alternative.actionLabel + ' · ' + alternative.title, () => go(alternative)));
      }
      panel.append(element('h3', '', '也可以选择'), choices);
    }
    if (decisionState && !usesDemo()) {
      const options = { mode, trigger };
      const prompt = coach.makeManualPrompt(decisionState, options);
      if (prompt) {
        panel.append(element('h3', '', '让模型选下一张卡'), drawModelChoice());
        const row = connection.models.find(entry => entry.id === selectedModel);
        if (row) {
          const previous = submissions.get(submissionKey(row));
          const asking = Boolean(activeModelRequest);
          const text = asking ? '正在等待模型…' : previous?.settled ? '本次模型请求已结算'
            : row.multiplier === null ? '点数未知' : '同意发送本轮摘要（' + row.multiplier + ' 点）';
          const ask = button(text, askSelected, 'primary');
          ask.disabled = asking || Boolean(feedbackPanel?.busy) || !row.available || Boolean(previous?.settled) || (!canSpend(row) && !previous?.uncertain);
          panel.append(element('p', 'muted', '仅发送本轮练习卡、自评、回合数和已确认的基频差。录音留在设备上。'), ask);
        }
        const details = element('details');
        const output = element('textarea');
        output.value = prompt;
        output.readOnly = true;
        output.setAttribute('aria-label', '本轮摘要');
        const input = element('textarea');
        input.placeholder = '粘贴返回的 JSON';
        const openClaude = element('a', '', '打开 Claude 对话');
        openClaude.href = 'https://claude.ai/new';
        openClaude.target = '_blank';
        openClaude.rel = 'noopener noreferrer';
        details.append(element('summary', '', '用自己的 Claude 或 ChatGPT 手动选卡'),
          element('p', 'muted', '复制后自行粘贴到已有对话，再将模型返回的 JSON 粘回来。打开链接只会打开空白对话。'), output,
          button('复制本轮摘要', async () => {
            try { await navigator.clipboard.writeText(prompt); } catch { output.select(); }
          }), openClaude, input,
          button('采用教练选择', () => {
            const accepted = coach.applyManualDecision(decisionState, input.value, options);
            if (accepted) {
              activeModelRequest?.controller.abort();
              activeModelRequest = null;
              decisionVersion++;
              result = accepted;
              render();
            } else notice('请选择本轮提供的动作。');
          }));
        panel.append(details);
      }
    }
    host.append(panel);
  }

  function render() {
    host.replaceChildren();
    const current = activeCard();
    const top = element('section', 'panel');
    top.append(element('h2', '', current.title));
    if (current.sample) {
      const phrase = element('p', 'prompt');
      const word = card === 'transfer-read' ? '地' : '递';
      const location = current.sample.indexOf(word);
      const preferred = takes[preference]?.confirmed ? takes[preference] :
        (takes.A?.confirmed ? takes.A : takes.B?.confirmed ? takes.B : null);
      if (location >= 0 && preferred) {
        phrase.append(document.createTextNode(current.sample.slice(0, location)),
          button(word, () => play(preferred, false), 'word-replay'),
          document.createTextNode(current.sample.slice(location + 1)));
      } else phrase.textContent = current.sample;
      top.append(phrase);
    }
    top.append(element('p', 'muted', current.instruction));
    if (material(card)) {
      const word = card === 'transfer-read' ? '地' : '递';
      top.append(element('p', 'muted', '目标字「' + word + '」· 拖动起止点圈出元音，再回听并确认。'));
    }
    const controls = element('div', 'control-row');
    if (card !== 'rest') {
      controls.append(button('试用合成音示例', demoPair), button('暂停练习', () => {
        pause('本轮已暂停，麦克风已关闭。');
        render();
      }));
    }
    controls.append(button('重新开始', () => {
      clearPair();
      reference = null;
      card = 'anchor-ab';
      rounds = 0;
      message = '已清空本轮录音。';
      render();
    }));
    top.append(controls);
    host.append(top);
    const status = element('p', 'notice', message);
    status.setAttribute('role', 'status');
    host.append(status);
    if (card === 'rest') return;

    if (reference) {
      const ref = element('section', 'panel');
      ref.append(element('h3', '', '上一轮保留的参照'), element('p', '', reference.from + ' · 录音 ' + reference.label),
        button('播放参照录音', () => play(reference.take, true)));
      if (reference.material && reference.material !== material(card)) {
        ref.append(element('p', 'muted', '已换材料。此参照仅供回听，本轮 A/B 请重新录制。'));
      }
      host.append(ref);
    }

    const grid = element('div', 'take-grid');
    grid.append(drawTake('A'), drawTake('B'));
    host.append(grid);
    const observations = element('section', 'panel');
    observations.append(element('h2', '', '回听与反馈'));
    const a = measure('A');
    const b = measure('B');
    if (takes.A && takes.B && takes.A.demo !== takes.B.demo) {
      observations.append(element('p', 'notice', '一遍是示例，一遍是你的录音。请补齐同类录音再比较。'));
    } else if (a?.ok && b?.ok) {
      const d = pitch.compareTokens(a, b);
      let label = '当前片段无法比较。';
      if (d.ok) label = (usesDemo() ? '合成示例 ' : '目标字 ') + 'B 相对 A '
        + d.deltaSemitones.toFixed(1) + ' 半音。尚无个人重测基线。';
      observations.append(element('p', 'metric', label));
    }
    observations.append(
      field('哪遍更喜欢？', [['unsure', '尚未选择'], ['A', 'A'], ['B', 'B'], ['same', '差不多']],
        preference, v => { preference = v; }),
      field('与想要的声音相比', [['unsure', '不确定'], ['closer', '更接近'], ['same', '差不多'], ['farther', '更远']],
        goalFit, v => { goalFit = v; }),
      field('这次费力吗？', [['unknown', '尚未选择'], ['easy', '轻松'], ['some', '稍用力'], ['high', '很费力'], ['pain', '有疼痛']],
        effort, v => {
          if (v === 'pain' || v === 'high') {
            pause(v === 'pain' ? '你报告了疼痛，本轮已结束。' : '你报告这轮很费力，先休息。');
          } else effort = v;
        }),
      field('教练方式', [['adaptive', '自适应 · Pre-Release'], ['fixed', '固定顺序']], mode, v => { mode = v; }),
      result && decisionState && !usesDemo() && coach.makeManualPrompt(decisionState, { trigger, mode })
        ? connectionMessage() : drawModelChoice(),
      button('完成本轮，给我反馈', () => evaluate('round-complete'), 'primary'),
      button('没找到感觉', () => evaluate('stuck')));
    host.append(observations);
    if (feedbackPanel) host.append(feedbackPanel.draw());
    drawResult();
  }

  window.addEventListener('pagehide', () => {
    clearPair();
    reference = null;
    if (context && context.state !== 'closed') context.close().catch(() => {});
  });
  window.addEventListener('online', checkConnection);
  window.addEventListener('offline', checkConnection);
  render();
  checkConnection();
})();
