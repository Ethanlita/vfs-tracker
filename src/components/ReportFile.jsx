import React, { useEffect, useRef, useState } from 'react';
import { resolveAttachmentUrl } from '../utils/attachments.js';

/** 从签名后的 CDN 地址提取可重新授权的会话对象键。 */
function getReportLocation(value) {
  if (!/^(https?:\/\/|s3:\/\/)/i.test(value)) return { key: value };
  const url = new URL(value);
  const parts = url.pathname.split('/').filter(Boolean);
  // CDN 地址以 voice-tests 开头；path-style S3 地址可能先带一个桶名。
  const index = parts[0] === 'voice-tests' ? 0 : (parts[1] === 'voice-tests' ? 1 : -1);
  const key = index < 0 ? null : parts.slice(index).map(decodeURIComponent).join('/');
  return { key, url: url.protocol === 's3:' ? null : url.href };
}

/**
 * 独立加载报告文件，失败可仅刷新本文件；已取得指标不依赖文件状态。
 * @param {{fileKey:string,label:string,image?:boolean}} props - 文件标识、名称及预览方式。
 * @returns {JSX.Element} 文件预览、下载入口或可恢复的错误状态。
 */
export default function ReportFile({ fileKey, label, image = false }) {
  const [state, setState] = useState({ loading: true, url: '', error: false });
  const [revision, setRevision] = useState(0);
  const pending = useRef(false);
  useEffect(() => {
    let active = true;
    pending.current = true;
    setState({ loading: true, url: '', error: false });
    async function loadFile() {
      const location = getReportLocation(fileKey);
      if (location.url && (revision === 0 || !location.key)) return location.url;
      if (!location.key) throw new Error('缺少报告文件路径');
      return resolveAttachmentUrl(location.key);
    }
    loadFile().then(url => {
      if (active) setState({ loading: false, url, error: !url });
    }).catch(() => {
      if (active) setState({ loading: false, url: '', error: true });
    }).finally(() => { if (active) pending.current = false; });
    return () => { active = false; };
  }, [fileKey, revision]);

  /** 同步锁定重复重试，重新申请临时地址以恢复失败或过期链接。 */
  const refresh = () => {
    if (pending.current) return;
    pending.current = true;
    setState({ loading: true, url: '', error: false });
    setRevision(value => value + 1);
  };
  return <section aria-label={label} className="border rounded-lg p-3 space-y-2 [overflow-wrap:anywhere]">
    <p className="text-sm text-gray-600">{label}</p>
    {state.loading && <p role="status">正在获取文件访问地址...</p>}
    {state.error && <p role="alert">无法打开此文件，请重试获取访问地址。</p>}
    {!state.loading && !state.error && state.url && (image
      ? <img src={state.url} alt={label} className="w-full h-auto rounded" onError={() => setState({ loading: false, url: '', error: true })} />
      : <a href={state.url} target="_blank" rel="noopener noreferrer" className="inline-block px-4 py-2 bg-green-600 text-white rounded-lg">{'下载' + label}</a>)}
    <button type="button" disabled={state.loading} onClick={refresh} className="text-sm text-purple-700 underline disabled:opacity-50">
      {state.error ? '重试文件链接' : '刷新文件链接'}
    </button>
  </section>;
}
