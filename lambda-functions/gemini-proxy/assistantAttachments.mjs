/** @file 校验只随本轮发送的内存附件，返回供模型适配器使用的规范化内容。 */
import { Buffer } from 'node:buffer';
import { inspectAttachment } from './assistantAttachmentFormat.mjs';

import { ASSISTANT_ATTACHMENT_FORMATS as formats, ASSISTANT_ATTACHMENT_LIMITS as limits, attachmentError } from './assistantAttachmentPolicy.mjs';

/** 文件大小按未编码字节计量。格式须同时符合文件名、声明类型（若有）和容器内容。 */
export function validateAssistantAttachments(files, selectedModel) {
  if (!Array.isArray(files)) throw attachmentError('assistant_attachment_invalid');
  if (files.length > limits.count) throw attachmentError('assistant_attachment_limit', 413);
  let total = 0;
  return files.map(file => {
    if (!file || typeof file.name !== 'string' || file.name.trim() !== file.name ||
        Buffer.byteLength(file.name) > 200 || /[\\/\p{Cc}\p{Cf}]/u.test(file.name) ||
        !(file.bytes instanceof Uint8Array) || !file.bytes.byteLength ||
        (file.mimeType != null && typeof file.mimeType !== 'string')) throw attachmentError('assistant_attachment_invalid');
    const ext = /^.+\.([a-z0-9]+)$/i.exec(file.name)?.[1].toLowerCase();
    const descriptor = Object.hasOwn(formats, ext) ? formats[ext] : null;
    if (!descriptor) throw attachmentError('assistant_attachment_type', 415);
    const { mimeType, kind, aliases } = descriptor;
    const declared = (file.mimeType || '').split(';', 1)[0].trim().toLowerCase();
    if (declared && declared !== 'application/octet-stream' && declared !== mimeType && !aliases.includes(declared))
      throw attachmentError('assistant_attachment_type', 415);
    total += file.bytes.byteLength;
    if (total > limits.totalBytes || file.bytes.byteLength > (kind === 'document' ? limits.documentBytes : limits.mediaBytes))
      throw attachmentError('assistant_attachment_limit', 413);
    if (!selectedModel?.attachmentTypes?.includes(kind)) throw attachmentError('assistant_attachment_model', 422);
    // Claude 限制单张图编码后的大小；前端可先压缩，服务端仍独立校验。
    if (selectedModel.provider === 'anthropic' && kind === 'image' && 4 * Math.ceil(file.bytes.byteLength / 3) > limits.claudeImageEncodedBytes)
      throw attachmentError('assistant_attachment_provider_limit', 413);
    const bytes = Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength);
    return { name: file.name, mimeType, bytes, ...inspectAttachment(bytes, mimeType) };
  });
}
