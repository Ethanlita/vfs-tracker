import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { attachmentModelIssue } from '../utils/voiceChatAttachments.js';

/** 仅为已经打开的本地图片/录音预览创建对象地址，关闭或移除时释放。 */
function ChatFile({ entry, disabled, onRemove }) {
  const { file, kind } = entry;
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (!open || kind === 'document') return;
    const src = URL.createObjectURL(file);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [open, file, kind]);
  const size = file.size < 1048576 ? Math.ceil(file.size / 1024) + ' KiB' : (file.size / 1048576).toFixed(1) + ' MiB';
  return <li className="vc-attachment">
    <div className="vc-attachment-row">
      {kind === 'document' ? <span>{file.name}</span> :
        <button type="button" disabled={disabled} aria-expanded={open} aria-label={'预览「' + file.name + '」'}
          onClick={() => setOpen(v => !v)}>{file.name}</button>}
      <small>{size}</small>
      <button type="button" className="vc-attachment-remove" disabled={disabled} aria-label={'移除附件「' + file.name + '」'}
        onClick={() => onRemove(entry.id)}><X size={15} aria-hidden="true" /></button>
    </div>
    {open && url && (kind === 'image' ? <img src={url} alt={file.name} /> : <audio aria-label={file.name} src={url} controls preload="metadata" />)}
  </li>;
}

export default function VoiceChatAttachments({ files, catalog, model, disabled, onModel, onRemove }) {
  if (!files.length) return null;
  const selected = catalog?.models?.find(m => m.id === model && m.available);
  const issue = attachmentModelIssue(selected, files);
  const alternatives = issue ? catalog?.models?.filter(m => m.available && !attachmentModelIssue(m, files)) || [] : [];
  return <div className="vc-chat-files">
    <ul aria-label="本轮附件">{files.map(entry => <ChatFile key={entry.id} entry={entry} disabled={disabled} onRemove={onRemove} />)}</ul>
    {issue ? <div role="status">{issue}{alternatives.length === 0 && '请移除该附件后发送。'}
      {alternatives.map(m => <button type="button" key={m.id} disabled={disabled} className="vc-attachment-switch"
        onClick={() => onModel(m.id)}>{'切换到 ' + m.label + ' · ' + m.multiplier + ' 点'}</button>)}</div>
      : <p>点击发送后，本轮附件将交给{selected?.label}。VFS 不保存原文件。</p>}
  </div>;
}
