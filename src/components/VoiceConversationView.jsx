import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowUp, AudioLines, BookOpen, CalendarDays, ChevronDown, CirclePlay, History,
  Layers, ListChecks, MessageCircle, MessageSquare, Mic, Plus, SlidersHorizontal
} from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import PreReleaseBadge from './PreReleaseBadge.jsx';
import VoiceModelControls from './VoiceModelControls.jsx';
import { SKILLS } from './VoiceAssistantSkills.js';
import './VoiceConversationView.css';

const skillIcons = {
  sentence_analysis: AudioLines,
  interactive_test: Mic,
  exercise_recommendation: Layers,
  interactive_practice: CirclePlay,
  plan_management: CalendarDays,
  today_practice: ListChecks
};

function SkillChoices({ disabled, onSelect, recommendationPoints }) {
  const recommendationHelp = useId();
  return <fieldset className="vc-skills">
    <legend>练习功能<PreReleaseBadge /></legend>
    <div className="vc-skill-grid">{SKILLS.map(skill => {
      const Icon = skillIcons[skill.id] || BookOpen;
      return <button key={skill.id} type="button" disabled={disabled} onClick={() => onSelect(skill.id)}
        aria-describedby={skill.id === 'exercise_recommendation' ? recommendationHelp : undefined}>
        <Icon size={18} aria-hidden="true" />{skill.label}
      </button>;
    })}</div>
    <p id={recommendationHelp} className="mt-2 text-xs leading-relaxed text-slate-600">
      推荐练习卡会参考近期测量摘要。缺少测量时可免费读一句。{recommendationPoints
        ? '模型选卡每次 ' + recommendationPoints + ' 点。' : '模型选卡按所选模型计点。'}原始录音留在本机。
    </p>
    <button type="button" className="mt-1 min-h-9 text-sm text-pink-800 underline underline-offset-2"
      disabled={disabled} onClick={() => onSelect('exercise_library')}>自行选练习</button>
  </fieldset>;
}

function safeSource(url) {
  if (typeof url !== 'string') return null;
  try {
    const resolved = new URL(url, window.location.origin);
    if (resolved.origin === window.location.origin && url.startsWith('/') && !url.startsWith('//')) return resolved.href;
    if (/^https:\/\//i.test(url) && resolved.protocol === 'https:') return resolved.href;
  } catch { return null; }
  return null;
}

function Sources({ citations }) {
  if (!citations?.length) return null;
  return <ul className="vc-sources" aria-label="引用资料">
    {citations.map((source, index) => {
      const href = safeSource(source.url);
      return <li key={source.id || index}><BookOpen size={13} aria-hidden="true" />
        {href ? <a href={href.startsWith(window.location.origin + '/') ? href.slice(window.location.origin.length) : href}
          target="_blank" rel="noreferrer">{source.title}</a> : source.title}
      </li>;
    })}
  </ul>;
}

const replyMarkdownElements = ['p', 'strong', 'em', 'ul', 'ol', 'li', 'code', 'pre', 'br'];

/**
 * 显示一轮对话及其关联卡片；手动启动的练习只有卡片自身。
 * @param {object} props 消息、反馈回调、操作控件与属于本轮的活动面板。
 * @returns {JSX.Element} 对话时间线的一项。
 */
function Turn({ message, onFeedback, renderActions, skillPanel }) {
  if (message.role === 'skill') {
    return <div className="vc-local-skill">{skillPanel || renderActions?.(message)}</div>;
  }
  if (message.role !== 'user' && message.role !== 'assistant') {
    return <article className="vc-note"><span>练习记录</span><p>{message.content}</p></article>;
  }
  const fromUser = message.role === 'user';
  const covered = message.contextUsage?.coveredMessages;
  return <article className={'vc-turn ' + (fromUser ? 'vc-user' : 'vc-assistant')} aria-label={fromUser ? '你的消息' : '助手回复'}>
    {!fromUser && <div className="vc-avatar" aria-hidden="true"><AudioLines size={18} /></div>}
    <div className="vc-turn-inner">
      <div className="vc-turn-who">{fromUser ? '你' : '练声助手'}
        {!fromUser && message.model && <small>{message.model}</small>}
        {!fromUser && Number.isSafeInteger(covered) && covered > 0 && <small className="vc-context-summary">已用历史摘要 · {covered} 条消息</small>}
      </div>
      {fromUser ? <div className="vc-message">{message.content}</div> :
        <div className="vc-message vc-markdown">
          <ReactMarkdown skipHtml allowedElements={replyMarkdownElements} unwrapDisallowed>{message.content}</ReactMarkdown>
        </div>}
      <Sources citations={message.citations} />
      {renderActions?.(message)}
      {skillPanel}
      {!fromUser && <button type="button" className="vc-feedback-icon" aria-label="反馈这条回复"
        title="反馈这条回复" onClick={() => onFeedback(message)}>
        <MessageSquare size={15} aria-hidden="true" />
      </button>}
    </div>
  </article>;
}

/**
 * 以时间线展示会话，保持活动练习与发起它的回复对齐。
 * @param {object} props 当前会话、输入框、练习面板及交互回调。
 * @returns {JSX.Element} 完整的练声助手对话视图。
 */
export default function VoiceConversationView({
  threads = [], activeId, onSelect, onNew, conversation = [], draft = '', onDraft, onSend,
  model, onModel, catalog, disabled, busy, compacting, canSend, error, onRetry, retryLabel = '重试加载账户数据', onFeedback,
  onLaunch, renderActions, skillPanel, skillKey, skillAfterId, storageWarning, pendingMessage, children
}) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  const historyId = useId(), toolsId = useId(), inputId = useId();
  const scroll = useRef(null), activeSkill = useRef(null), following = useRef(true);
  const toolTrigger = useRef(null), toolsContainer = useRef(null);
  const previous = useRef({});
  const hasMessages = Boolean(conversation.length || pendingMessage || skillPanel);
  const pending = typeof pendingMessage === 'string' ? pendingMessage : pendingMessage?.content;
  const skillBound = Boolean(skillPanel && skillAfterId && conversation.some(turn => turn.id === skillAfterId && (turn.role === 'assistant' || turn.role === 'skill')));
  const inlineSkill = skillPanel && <div ref={activeSkill} className="vc-inline-skill">{skillPanel}</div>;
  const chooseSkill = id => {
    setToolsOpen(false);
    following.current = true;
    onLaunch(id);
  };
  const activateThread = callback => {
    setHistoryOpen(false);
    setToolsOpen(false);
    following.current = true;
    callback();
  };

  useLayoutEffect(() => {
    const viewport = scroll.current;
    if (!viewport) return;
    const prev = previous.current;
    const changedThread = prev.activeId !== activeId;
    if (activeSkill.current && !changedThread && (prev.skillKey !== skillKey || prev.skillAfterId !== skillAfterId)) {
      const panelTop = activeSkill.current.getBoundingClientRect().top;
      const turnTop = activeSkill.current.closest('.vc-assistant')?.getBoundingClientRect().top ?? panelTop;
      // 短回复与练习开头一起进入视野；长回复仍会给卡片留出半屏。
      const top = Math.max(turnTop, panelTop - viewport.clientHeight / 2);
      viewport.scrollTop += top - viewport.getBoundingClientRect().top - 16;
    } else if (changedThread || following.current) {
      viewport.scrollTop = viewport.scrollHeight;
    }
    previous.current = { activeId, skillKey, skillAfterId };
  }, [activeId, conversation.length, pending, skillKey, skillAfterId]);

  useEffect(() => {
    if (!toolsOpen) return;
    const outside = event => {
      if (!toolsContainer.current?.contains(event.target)) setToolsOpen(false);
    };
    const escape = event => {
      if (event.key === 'Escape') {
        setToolsOpen(false);
        toolTrigger.current?.focus();
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [toolsOpen]);

  const recommendationPoints = catalog?.models?.find(option => option.id === model && option.available)?.multiplier;
  const sendable = !disabled && canSend && Boolean(draft.trim());
  const submit = event => {
    event.preventDefault();
    if (sendable) {
      following.current = true;
      setToolsOpen(false);
      onSend();
    }
  };

  return <div className="vc-shell">
    <aside className="vc-sidebar" aria-label="对话记录">
      <div className="vc-rail-tools">
        <h2 className="vc-rail-title"><History size={17} aria-hidden="true" />对话列表</h2>
        <button className="vc-history-switch" type="button" aria-controls={historyId}
          aria-expanded={historyOpen} onClick={() => setHistoryOpen(!historyOpen)}>
          <History size={17} aria-hidden="true" />对话列表<ChevronDown size={14} aria-hidden="true" />
        </button>
        <button className="vc-new" type="button" disabled={disabled} onClick={() => activateThread(onNew)}>
          <Plus size={17} aria-hidden="true" />新对话
        </button>
      </div>
      <nav id={historyId} data-expanded={historyOpen} aria-label="历史对话" className="vc-history">
        <p className="vc-scope-note">对话仅保存在本标签页</p>
        {threads.length === 0 ? <p>还没有历史对话</p> : threads.map(thread => {
          const title = thread.title || '新对话';
          return <button type="button" key={thread.id} disabled={disabled} aria-current={thread.id === activeId ? 'page' : undefined}
            aria-label={'打开对话「' + title + '」'} title={title} onClick={() => activateThread(() => onSelect(thread.id))}>
            <MessageCircle size={16} aria-hidden="true" /><span>{title}</span>
          </button>;
        })}
      </nav>
    </aside>

    <section className="vc-stage" aria-label="练声助手对话">
      <header className="vc-header">
        <div className="vc-heading"><h1>交互式练声助手</h1><PreReleaseBadge /></div>
        <button type="button" className="vc-page-feedback" onClick={() => onFeedback(null)}>
          <MessageSquare size={15} aria-hidden="true" />我的反馈
        </button>
      </header>
      <div ref={scroll} className="vc-scroll" onScroll={event => {
        const node = event.currentTarget;
        following.current = node.scrollHeight - node.scrollTop - node.clientHeight < 100;
        setAwayFromBottom(!following.current);
      }}>
        {!hasMessages && <div className="vc-empty">
          <div className="vc-welcome-mark" aria-hidden="true"><AudioLines size={31} strokeWidth={1.7} /></div>
          <h2>今天想练什么？</h2>
          <SkillChoices disabled={disabled} onSelect={chooseSkill} recommendationPoints={recommendationPoints} />
        </div>}
        <div role="log" aria-live="polite" aria-label="对话消息" className="vc-timeline">
          {conversation.map(message => <Turn key={message.id} message={message} onFeedback={onFeedback}
            renderActions={renderActions} skillPanel={skillBound && message.id === skillAfterId ? inlineSkill : null} />)}
          {pending && <div className="vc-turn vc-user"><div className="vc-turn-inner">
            <div className="vc-turn-who">你</div><p className="vc-message">{pending}</p>
          </div></div>}
          {!skillBound && inlineSkill}
        </div>
      </div>

      <div className="vc-dock">
        {awayFromBottom && hasMessages && <button type="button" className="vc-jump" onClick={() => {
          if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
          following.current = true;
          setAwayFromBottom(false);
        }}><ChevronDown size={14} aria-hidden="true" />回到对话底部</button>}
        {busy && <p className="vc-status" role="status">{compacting ? '正在整理较早对话…' : '正在处理…'}</p>}
        {error && <div className="vc-warning" role="alert">{error}{onRetry &&
          <button type="button" disabled={disabled} onClick={onRetry}>{retryLabel}</button>}</div>}
        {storageWarning && <p className="vc-warning" role="alert">{storageWarning}</p>}
        <form className="vc-composer" onSubmit={submit}>
          <label className="sr-only" htmlFor={inputId}>给练声助手发消息</label>
          <textarea id={inputId} rows="2" maxLength={2000} value={draft} disabled={disabled} placeholder="给练声助手发消息…"
            onChange={event => onDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (window.matchMedia?.('(pointer: coarse)').matches && !event.ctrlKey && !event.metaKey) return;
              event.preventDefault();
              if (sendable) event.currentTarget.form.requestSubmit();
            }} />
          <div className="vc-toolbar">
            {hasMessages && <div ref={toolsContainer} className="vc-tools">
              <button type="button" ref={toolTrigger} disabled={disabled} className="vc-toolbtn"
                aria-label="练习功能" title="练习功能" aria-expanded={toolsOpen} aria-controls={toolsId}
                onClick={() => setToolsOpen(!toolsOpen)}><SlidersHorizontal size={17} aria-hidden="true" /><span>练习功能</span></button>
              {toolsOpen && <div id={toolsId} className="vc-tool-menu"><SkillChoices disabled={disabled} onSelect={chooseSkill} recommendationPoints={recommendationPoints} /></div>}
            </div>}
            <VoiceModelControls catalog={catalog} model={model} onModel={onModel} disabled={disabled} />
            <button type="submit" className="vc-send" aria-label="发送" title="发送" disabled={!sendable}>
              <ArrowUp size={20} strokeWidth={2.5} aria-hidden="true" />
            </button>
          </div>
        </form>
        <details className="vc-privacy"><summary>发送给模型的内容</summary>
          <p>所选模型会收到你的消息和本对话的历史。较长的对话会使用早期消息摘要。按需查询的个人记录、测量摘要和知识资料也会提供给模型。发送录音时会单独征求你的同意。</p>
        </details>
      </div>
    </section>
    {children}
  </div>;
}
