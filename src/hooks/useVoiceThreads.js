import { useMemo, useSyncExternalStore } from 'react';
import { EXERCISES, SKILLS } from '../components/VoiceAssistantSkills.js';

const skillTitles = new Map(SKILLS.map(skill => [skill.id, skill.label]));

// 旧版菜单用两条同名消息标记本地面板。只识别当时实际使用的标签及消息结构。
const legacyCardActions = new Map([
  ...SKILLS.map(({id, label}) => [label, {type:'skill', skill:id, label}]),
  ...EXERCISES.map(({id, title}) => [title, {type:'skill', skill:'interactive_practice', cardId:id, label:title}]),
  ['今天的练习', {type:'skill', skill:'today_practice', label:'今天的练习'}],
]);

/**
 * 合并旧版 markCard 留下的界面占位消息，保留真实对话、回执以及正在进行的练习。
 * @param {object} thread 刚从标签页还原的对话，消息均已有 id。
 */
function restoreCardAnchors(thread) {
  const turns = [];
  for (const row of thread.conversation) {
    const user = turns.at(-1);
    const action = legacyCardActions.get(row.content);
    if (row.model !== '练习卡' || row.role !== 'assistant' || !action ||
        !Number.isSafeInteger(row.boundary?.auditEnd) || user?.role !== 'user' || user.content !== row.content ||
        !Object.keys(user).every(key => ['id','role','content'].includes(key)) ||
        !Object.keys(row).every(key => ['id','role','content','model','boundary'].includes(key))) {
      turns.push(row);
      continue;
    }
    turns.pop();
    const answer = turns.at(-1);
    const offered = answer?.role === 'assistant' && answer.actions?.length === 1 ? answer.actions[0] : null;
    const offeredCard = offered?.skill === 'interactive_practice' ? offered.cardId || EXERCISES[0]?.id : undefined;
    if (offered?.type === 'skill' && offered.skill === action.skill && offeredCard === action.cardId) {
      if (thread.skillAfterId === row.id) thread.skillAfterId = answer.id;
    } else {
      turns.push({id:row.id, role:'skill', content:row.content, actions:[action], boundary:row.boundary});
    }
  }
  thread.conversation = turns;
}

function emptyThread() {
  return { id: crypto.randomUUID(), conversation: [], history: [], attempts: [], audit: [], drafts: [],
    draft: '', view: '', flow: null };
}

function fromStorage(data) {
  if (!data || typeof data !== 'object') return null;
  const fresh = emptyThread();
  const thread = { ...fresh, ...data, id: typeof data.id === 'string' && data.id ? data.id : fresh.id };
  for (const key of ['history', 'attempts', 'audit', 'drafts']) {
    if (!Array.isArray(thread[key])) thread[key] = [];
  }
  thread.conversation = (Array.isArray(data.conversation) ? data.conversation : [])
    .filter(row => row && typeof row.content === 'string')
    .map(row => row.id ? row : { ...row, id: crypto.randomUUID() });
  // A retired standalone exercise picker can still occur in older tab snapshots.
  if (thread.view === 'library') { thread.view=''; thread.skillAfterId=''; }
  thread.conversation = thread.conversation.filter(row => !(row.role === 'skill' && row.actions?.[0]?.skill === 'exercise_library'));
  restoreCardAnchors(thread);
  return thread;
}

function titleOf(thread) {
  const firstShortcut = thread.conversation.find(row => row.role === 'skill' || row.intent === 'exercise_recommendation');
  const shortcutTitle = firstShortcut?.role === 'skill' ? firstShortcut.content :
    (firstShortcut || thread.recommendationRetry ? skillTitles.get('exercise_recommendation') : '');
  const content = thread.conversation.find(row => row.role === 'user' && row.content.trim())?.content ||
    shortcutTitle || skillTitles.get(thread.flow?.skill) || thread.conversation.find(row => row.content.trim())?.content ||
    ({plans:'练习计划', cards:'推荐练习卡'})[thread.view] || thread.draft || '';
  const chars = Array.from(content.trim().replace(/\s+/g, ' '));
  return chars.length ? chars.slice(0, 28).join('') + (chars.length > 28 ? '…' : '') : '新对话';
}

function isEmpty(thread) {
  return !thread.conversation.length && !thread.history.length && !thread.attempts.length &&
    !thread.drafts.length && !thread.audit.length && !thread.draft && !thread.flow && !thread.view && !thread.recommendationRetry;
}

/** 仅保存可在刷新后使用的摘要，本机回放用的音频与逐帧区段留在内存。 */
export function summarizeVoiceAttempt({blob, ...row}) {
  if (row.analysis?.voicedRegions) {
    row.analysis = {...row.analysis};
    delete row.analysis.voicedRegions;
  }
  return {...row,hasRecording:Boolean(blob || row.hasRecording)};
}

function toStorage(thread) {
  return { ...thread, attempts: thread.attempts.map(summarizeVoiceAttempt) };
}

// One sessionStorage record per thread. A quota error cannot erase a previously saved thread.
// The active pointer is optional: after an interrupted write the records themselves remain discoverable.
function openThreads(ownerId) {
  const records = new Map();
  const listeners = new Set();
  const key = 'vfs-assistant:threads:v2:' + encodeURIComponent(ownerId);
  const prefix = key + ':';
  const legacyKey = 'vfs-assistant:tab:v1:' + ownerId;
  let storage, storageIssue = false, legacyId, activeId, snapshot;
  const unsaved = new Set();

  function add(thread, updatedAt = Date.now(), storedBody = null) {
    records.set(thread.id, { thread, updatedAt, storedBody });
    return thread.id;
  }
  try {
    storage = window.sessionStorage;
    for (let i = 0; i < storage.length; i++) {
      const name = storage.key(i);
      if (!name?.startsWith(prefix)) continue;
      try {
        const row = JSON.parse(storage.getItem(name));
        const thread = fromStorage(row.thread);
        if (thread && prefix + thread.id === name) {
          add(thread, Number.isFinite(row.updatedAt) ? row.updatedAt : 0, JSON.stringify(row.thread));
        }
      } catch { storageIssue = true; }
    }
    const legacy = JSON.parse(storage.getItem(legacyKey) || 'null');
    if (legacy?.version === 1) {
      const { version: _version, ...data } = legacy;
      const thread = fromStorage(data);
      legacyId = thread.id;
      if (!records.has(legacyId)) add(thread);
    }
    activeId = storage.getItem(key);
  } catch { storageIssue = true; }
  if (!records.has(activeId)) {
    activeId = [...records.values()].sort((a,b) => b.updatedAt - a.updatedAt)[0]?.thread.id || add(emptyThread());
  }

  function refresh() {
    snapshot = {
      activeId, initialThread: records.get(activeId).thread, storageIssue: storageIssue || unsaved.size > 0,
      threads: [...records.values()].sort((a,b) => b.updatedAt - a.updatedAt)
        .map(({thread, updatedAt}) => ({id:thread.id, title:titleOf(thread), updatedAt})),
      newThread, selectThread, saveThread, deleteThread,
    };
    listeners.forEach(notify => notify());
  }
  function persist(record) {
    try {
      if (!storage) throw Error('storage_unavailable');
      const body = toStorage(record.thread);
      const json = JSON.stringify(body);
      if (record.storedBody !== json) {
        storage.setItem(prefix + record.thread.id, JSON.stringify({ updatedAt: record.updatedAt, thread: body }));
        record.storedBody = json;
      }
      storage.setItem(key, activeId);
      if (legacyId === record.thread.id) {
        storage.removeItem(legacyKey);
        legacyId = undefined;
      }
      unsaved.delete(record.thread.id);
      storageIssue = false;
    } catch { unsaved.add(record.thread.id); }
  }
  function saveThread(data) {
    if (data.id !== activeId) return;
    const record = records.get(activeId);
    // Preserve any fields that belonged to an older tab snapshot.
    const thread = { ...record.thread, ...data };
    // Touch only when a visible message, exercise, recording or draft changed.
    if (record.thread.conversation !== thread.conversation || record.thread.draft !== thread.draft ||
        record.thread.flow !== thread.flow || record.thread.view !== thread.view || record.thread.attempts !== thread.attempts) {
      record.updatedAt = Date.now();
    }
    record.thread = thread;
    persist(record);
    refresh();
  }
  function selectThread(id) {
    if (id === activeId || !records.has(id)) return;
    activeId = id;
    persist(records.get(id));
    refresh();
  }
  function deleteThread(id) {
    if (!records.has(id)) return false;
    try {
      // Remove both encodings before forgetting the record. A failed removal must remain retryable.
      if (legacyId === id) {
        storage.removeItem(legacyKey);
        legacyId = undefined;
      }
      storage.removeItem(prefix + id);
    } catch {
      unsaved.add(id);
      refresh();
      return false;
    }
    records.delete(id);
    unsaved.delete(id);
    if (activeId === id) {
      activeId = [...records.values()].sort((a,b) => b.updatedAt - a.updatedAt)[0]?.thread.id || add(emptyThread());
      persist(records.get(activeId));
    }
    refresh();
    return true;
  }
  function newThread() {
    if (isEmpty(records.get(activeId).thread)) return;
    const spare = [...records.values()].find(record => isEmpty(record.thread));
    selectThread(spare?.thread.id || add(emptyThread()));
  }
  refresh();
  return {
    read: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
}

export function useVoiceThreads(ownerId) {
  const store = useMemo(() => openThreads(ownerId), [ownerId]);
  return useSyncExternalStore(store.subscribe, store.read, store.read);
}
