import { useEffect, useId, useRef, useState } from 'react';
import { Check, Copy, MessageSquare, Undo2 } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import './VoiceReplyContent.css';

const plugins = [remarkGfm];
const elements = [
  'p', 'strong', 'em', 'del', 'ul', 'ol', 'li', 'input', 'code', 'pre', 'br', 'hr',
  'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'a', 'sup', 'section',
  'table', 'thead', 'tbody', 'tr', 'th', 'td',
];

/** 回复中的链接仅允许同站地址和使用 HTTP(S) 的外部网页。 */
function ReplyLink({ href, children, id }) {
  if (!href) return children;
  let url;
  try {
    url = new URL(href, window.location.href);
  } catch {
    return children;
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return children;
  const external = url.origin !== window.location.origin;
  return <a id={id} href={url.href} target={external ? '_blank' : undefined}
    rel={external ? 'noopener noreferrer' : undefined}>{children}</a>;
}

/** 表格保留原生行列表头，窄屏和键盘用户可以单独滚动。 */
function ReplyTable({ children }) {
  return <div className="vc-reply-table" role="region" aria-label="回复表格" tabIndex={0}>
    <table>{children}</table>
  </div>;
}

/** GFM 表格的首行定义列标题，显式关联列并保留 Markdown 指定的对齐方式。 */
function ReplyColumnHeader({ children, style }) {
  return <th scope="col" style={style}>{children}</th>;
}

const components = { a: ReplyLink, table: ReplyTable, th: ReplyColumnHeader };

/** 用 GFM 显示模型原文。跳过原始 HTML 与图片，避免打开对话就向外部请求资源。 */
export function VoiceReplyContent({ content }) {
  const prefix = useId();
  return <div className="vc-message vc-markdown vc-reply-content">
    <ReactMarkdown remarkPlugins={plugins} remarkRehypeOptions={{ clobberPrefix: 'vc-' + prefix + '-' }}
      components={components} skipHtml allowedElements={elements} unwrapDisallowed>
      {content}
    </ReactMarkdown>
  </div>;
}

/** 用同一份文案标记图标并显示悬停或键盘焦点提示，禁用态也可悬停查看原因。 */
function ReplyAction({ label, hint = label, buttonRef, children, ...buttonProps }) {
  return <span className="vc-reply-action">
    <button type="button" aria-label={label} ref={buttonRef} {...buttonProps}>{children}</button>
    <span className="vc-reply-tooltip" role="tooltip">{hint}</span>
  </span>;
}

/** 对话与练习卡使用相同的反馈图标和焦点提示，调用方决定反馈对象。 */
export function VoiceFeedbackAction({label, onClick}) {
  return <ReplyAction label={label} onClick={onClick}><MessageSquare size={16} aria-hidden="true" /></ReplyAction>;
}

/** 卡片反馈保留独立的无障碍名称和本卡诊断上下文。 */
export function PracticeFeedbackAction({onClick}) {
  return <div className="vc-reply-actions" role="group" aria-label="练习卡操作">
    <VoiceFeedbackAction label="反馈这张练习卡" onClick={onClick}/>
  </div>;
}

/** 每条助手回复可复制原文、反馈；可回滚的末轮由会话组件确定。 */
export function VoiceReplyActions({ content, onFeedback, onRollback, rollbackDisabled = false, rollbackReason }) {
  const [copyState, setCopyState] = useState('');
  const copyButton = useRef(null);
  const manualText = useRef(null);
  const reasonId = useId();

  useEffect(() => {
    if (copyState === 'manual') {
      manualText.current?.focus({ preventScroll: true });
      manualText.current?.select();
    }
    if (copyState === 'copied') {
      const timer = window.setTimeout(() => setCopyState(''), 2400);
      return () => window.clearTimeout(timer);
    }
  }, [copyState]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(content);
      setCopyState('copied');
    } catch {
      // 权限被拒或浏览器没有剪贴板 API 时，让用户使用系统的复制操作。
      setCopyState('manual');
    }
  }

  return <div className="vc-reply-tools">
    <div className="vc-reply-actions" role="group" aria-label="回复操作">
      <ReplyAction onClick={copy} buttonRef={copyButton} label="复制这条回复">
        {copyState === 'copied' ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
      </ReplyAction>
      <VoiceFeedbackAction onClick={onFeedback} label="反馈这条回复"/>
      {(onRollback || rollbackReason) && <ReplyAction onClick={onRollback}
        disabled={rollbackDisabled || !onRollback || Boolean(rollbackReason)}
        label="回滚上一轮" hint={rollbackReason || '回滚上一轮'}
        aria-describedby={rollbackReason ? reasonId : undefined}>
        <Undo2 size={16} aria-hidden="true" />
      </ReplyAction>}
      {rollbackReason && <small id={reasonId}>{rollbackReason}</small>}
      <span aria-live="polite" aria-atomic="true">{copyState === 'copied' ? '已复制' : ''}</span>
    </div>
    {copyState === 'manual' && <div className="vc-copy-fallback">
      <label>浏览器未能自动复制，请使用系统复制操作。
        <textarea aria-label="可复制的回复原文" ref={manualText} rows={3} readOnly value={content} />
      </label>
      <button type="button" onClick={() => { setCopyState(''); copyButton.current?.focus(); }}>收起原文</button>
    </div>}
  </div>;
}
