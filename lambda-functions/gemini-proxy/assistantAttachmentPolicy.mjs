/** @file 前后端共用的单轮附件格式与上限。大小均指字节。 */
export const ASSISTANT_ATTACHMENT_LIMITS = Object.freeze({
  count: 3, totalBytes: 16 * 1024 ** 2, documentBytes: 2 * 1024 ** 2,
  mediaBytes: 8 * 1024 ** 2, claudeImageEncodedBytes: 10_000_000,
});
const format = (mimeType, kind, aliases = []) => Object.freeze({ mimeType, kind, aliases: Object.freeze(aliases) });
const jpeg = format('image/jpeg', 'image');
export const ASSISTANT_ATTACHMENT_FORMATS = Object.freeze({
  jpg: jpeg, jpeg, png: format('image/png', 'image'), webp: format('image/webp', 'image'),
  pdf: format('application/pdf', 'document'), txt: format('text/plain', 'document'),
  md: format('text/markdown', 'document', ['text/plain', 'text/x-markdown']),
  wav: format('audio/wav', 'audio', ['audio/x-wav', 'audio/wave', 'audio/vnd.wave']),
  mp3: format('audio/mpeg', 'audio', ['audio/mp3']),
});

const textAndVision = Object.freeze(['image', 'document']);
const textVisionAndAudio = Object.freeze([...textAndVision, 'audio']);

/** 仅列出目录里已经逐一核实过原始录音输入的模型。 */
export function attachmentTypesForModel(modelId) {
  return modelId === 'gemini-4-hydrogen' || modelId === 'gemini-4-neon' ? textVisionAndAudio : textAndVision;
}

/** 校验失败只暴露错误类别；禁止在错误或日志里放置文件名、原文或原始字节。 */
export function attachmentError(code, status = 400) {
  return Object.assign(new Error(code), { code, status });
}
