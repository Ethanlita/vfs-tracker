import { ASSISTANT_ATTACHMENT_FORMATS as formats, ASSISTANT_ATTACHMENT_LIMITS as limits } from '../../lambda-functions/gemini-proxy/assistantAttachmentPolicy.mjs';

export const chatFileAccept = Object.keys(formats).map(ext => '.' + ext).join(',');

function formatOf(file) {
  const ext = /\.([a-z0-9]+)$/i.exec(file.name)?.[1].toLowerCase();
  return Object.hasOwn(formats, ext) ? formats[ext] : undefined;
}

/** 检查文件选择，并仅在内存中标识本次选择，供手动重试复用同一请求编号。 */
export function appendChatFiles(queue, files) {
  const selected = Array.from(files);
  if (selected.length + queue.length > limits.count) throw Error('每条消息最多可附上 ' + limits.count + ' 个文件。');
  let total = queue.reduce((n, entry) => n + entry.file.size, 0);
  const added = selected.map(file => {
    const format = formatOf(file);
    const mime = file.type?.toLowerCase().split(';')[0];
    if (!format || (mime && mime !== 'application/octet-stream' && mime !== format.mimeType && !format.aliases?.includes(mime))) {
      throw Error('文件格式不支持或与扩展名不符。请选择 PNG、JPEG、WebP、PDF、TXT、MD、WAV 或 MP3。');
    }
    const limit = format.kind === 'document' ? limits.documentBytes : limits.mediaBytes;
    if (!file.size || file.size > limit) throw Error('文件不能为空，文档上限为 2 MiB，图片和录音上限为 8 MiB。');
    total += file.size;
    return { id: crypto.randomUUID(), file, kind: format.kind };
  });
  if (total > limits.totalBytes) throw Error('本轮附件合计超过 16 MiB，请移除一个文件后再试。');
  return [...queue, ...added];
}

/** 依据当前目录和提供商的实际传输上限判断排队附件是否能发送。 */
export function attachmentModelIssue(model, queue) {
  if (!queue.length) return '';
  const bad = queue.find(entry => !model?.attachmentTypes?.includes(entry.kind));
  if (bad) return (model?.label || '当前模型') + ' 不支持' + ({ audio:'录音', image:'图片', document:'文档' }[bad.kind]) + '附件。';
  if (model.provider === 'anthropic' && queue.some(entry => entry.kind === 'image' && 4 * Math.ceil(entry.file.size / 3) > limits.claudeImageEncodedBytes)) {
    return '此图片超过 Claude 的编码容量，请缩小图片或选择其他模型。';
  }
  return '';
}

/** 只接受受信目录返回的 AWS HTTPS 入口；本地预览仅允许同源回环地址。 */
export function trustedAttachmentEndpoint(value, origin = globalThis.location?.origin) {
  if (typeof value !== 'string' || !value) return '';
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/attachments') return '';
    if (url.protocol === 'https:' && !url.port && /^[a-z0-9-]+(?:\.[a-z0-9-]+)?\.lambda-web\.[a-z0-9-]+\.on\.aws$/.test(url.hostname)) return url.href;
    if (url.origin === origin && ['http:', 'https:'].includes(url.protocol) && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)) return url.href;
  } catch { /* 非法 URL 不可接收身份凭证或附件。 */ }
  return '';
}

/** 传输时才建立 multipart 正文；文件不经过文本请求、会话摘要及反馈快照。 */
export function makeAttachmentForm(turn, files) {
  const body = new FormData();
  body.append('turn', JSON.stringify(turn));
  for (const file of files) body.append('file', file, file.name);
  return body;
}
