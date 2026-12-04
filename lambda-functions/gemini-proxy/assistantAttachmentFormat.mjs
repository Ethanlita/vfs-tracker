/** @file 在内存中核对支持的附件容器与解码资源边界；不运行或渲染附件内容。 */
import { attachmentError } from './assistantAttachmentPolicy.mjs';

function invalid() { throw attachmentError('assistant_attachment_invalid'); }
function limit() { throw attachmentError('assistant_attachment_limit', 413); }
const tag = (bytes, offset, size = 4) => bytes.toString('latin1', offset, offset + size);
function dimensions(width, height) {
  if (!width || !height) invalid();
  if (width > 8000 || height > 8000 || width * height > 25_000_000) limit();
}

/** PNG 文件从 IHDR 到 IEND 都必须是完整块，且至少包含一个非空的 IDAT。 */
function png(b) {
  if (b.length < 45 || b.readUInt32BE(0) !== 0x89504e47 || b.readUInt32BE(4) !== 0x0d0a1a0a ||
      b.readUInt32BE(8) !== 13 || tag(b, 12) !== 'IHDR') invalid();
  dimensions(b.readUInt32BE(16), b.readUInt32BE(20));
  let data = false;
  for (let i = 8; i + 12 <= b.length;) {
    const size = b.readUInt32BE(i), name = tag(b, i + 4);
    i += size + 12;
    if (i > b.length || name === 'acTL') invalid();
    if (name === 'IDAT' && size) data = true;
    if (name === 'IEND') {
      if (size || i !== b.length || !data) invalid();
      return;
    }
  }
  invalid();
}

/** JPEG 必须包含帧头、扫描段和结束标记；只读取帧头中的像素尺寸。 */
function jpeg(b) {
  if (b.length < 12 || b.readUInt16BE(0) !== 0xffd8 || b.readUInt16BE(b.length - 2) !== 0xffd9) invalid();
  let frame = false;
  for (let i = 2; i + 4 <= b.length;) {
    if (b[i++] !== 0xff) invalid();
    while (b[i] === 0xff) i++;
    if (i + 3 > b.length) invalid();
    const marker = b[i++];
    const length = b.readUInt16BE(i);
    if (length < 2 || i + length > b.length - 2) invalid();
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      if (length < 11) invalid();
      dimensions(b.readUInt16BE(i + 5), b.readUInt16BE(i + 3));
      frame = true;
    }
    if (marker === 0xda) {
      if (!frame || length < 8 || i + length >= b.length - 2) invalid();
      return;
    }
    i += length;
  }
  invalid();
}

/** WAV 和 WebP 均采用 RIFF，并使用偶数字节对齐的子块。 */
function riff(b, kind, visit) {
  if (b.length < 20 || tag(b, 0) !== 'RIFF' || tag(b, 8) !== kind || b.readUInt32LE(4) !== b.length - 8) invalid();
  for (let i = 12; i < b.length;) {
    if (i + 8 > b.length) invalid();
    const length = b.readUInt32LE(i + 4), start = i + 8, end = start + length + length % 2;
    if (end > b.length) invalid();
    visit(tag(b, i), start, length);
    i = end;
  }
}

function webp(b) {
  let frame = false;
  riff(b, 'WEBP', (name, start, length) => {
    if (name === 'ANIM' || name === 'ANMF') invalid();
    if (name === 'VP8X') {
      if (length !== 10 || b[start] & 2) invalid();
      dimensions(1 + b.readUIntLE(start + 4, 3), 1 + b.readUIntLE(start + 7, 3));
    } else if (name === 'VP8L') {
      if (length <= 5 || b[start] !== 0x2f) invalid();
      const bits = b.readUInt32LE(start + 1);
      dimensions(1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff));
      if (frame) invalid();
      frame = true;
    } else if (name === 'VP8 ') {
      if (length <= 10 || b.readUIntBE(start + 3, 3) !== 0x9d012a) invalid();
      dimensions(b.readUInt16LE(start + 6) & 0x3fff, b.readUInt16LE(start + 8) & 0x3fff);
      if (frame) invalid();
      frame = true;
    }
  });
  if (!frame) invalid();
}

function wav(b) {
  let format, dataLength = 0;
  riff(b, 'WAVE', (name, start, length) => {
    if (name === 'fmt ') {
      if (length < 16 || format) invalid();
      let codec = b.readUInt16LE(start);
      if (codec === 0xfffe && length >= 40) codec = b.readUInt16LE(start + 24);
      const channels = b.readUInt16LE(start + 2), rate = b.readUInt32LE(start + 4);
      const bytesPerSecond = b.readUInt32LE(start + 8), block = b.readUInt16LE(start + 12), bits = b.readUInt16LE(start + 14);
      if (![1, 3].includes(codec) || !channels || channels > 8 || rate < 8000 || rate > 192000 ||
          !(codec === 3 ? [32, 64] : [8, 16, 24, 32]).includes(bits) ||
          block !== channels * bits / 8 || bytesPerSecond !== rate * block) invalid();
      format = { block, bytesPerSecond };
    } else if (name === 'data') dataLength += length;
  });
  if (!dataLength || !format || dataLength % format.block !== 0) invalid();
  if (dataLength > format.bytesPerSecond * 900) limit();
}

// 读取 Layer III 帧长，允许变码率、ID3v2 标签和尾部 ID3v1 标签。
const MPEG1_RATES = [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320];
const MPEG2_RATES = [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160];
function mp3(b) {
  let i = 0, end = b.length, seconds = 0, frames = 0;
  if (tag(b, 0, 3) === 'ID3') {
    if (b.length < 10 || b[3] < 2 || b[3] > 4 || b.subarray(6, 10).some(n => n & 0x80)) invalid();
    const size = ((b[6] << 21) | (b[7] << 14) | (b[8] << 7) | b[9]);
    i = size + 10 + (b[3] === 4 && (b[5] & 16) ? 10 : 0);
  }
  if (end >= 128 && tag(b, end - 128, 3) === 'TAG') end -= 128;
  while (i + 4 <= end) {
    const header = b.readUInt32BE(i), version = (header >>> 19) & 3, layer = (header >>> 17) & 3;
    if ((header >>> 21) !== 0x7ff || version === 1 || layer !== 1) invalid();
    const regular = version === 3;
    const bitrate = (regular ? MPEG1_RATES : MPEG2_RATES)[(header >>> 12) & 15];
    const rate = [44100, 48000, 32000][(header >>> 10) & 3] / (regular ? 1 : version === 2 ? 2 : 4);
    if (!bitrate || !rate) invalid();
    i += Math.floor((regular ? 144000 : 72000) * bitrate / rate) + ((header >>> 9) & 1);
    seconds += (regular ? 1152 : 576) / rate;
    frames++;
    if (seconds > 900) limit();
  }
  if (i !== end || !frames) invalid();
}

/** PDF 只送模型作为文档。检查完整文件头、尾以及有效的交叉引用位置。 */
function pdf(b) {
  if (!/^%PDF-(?:1\.[0-7]|2\.0)(?:\r|\n)/.test(tag(b, 0, 12))) invalid();
  const trailer = /startxref\s+(\d{1,10})\s+%%EOF[\t \r\n]*$/.exec(b.toString('latin1', Math.max(0, b.length - 1024)));
  if (!trailer || Number(trailer[1]) >= b.length || Number(trailer[1]) < 8) invalid();
  const entry = tag(b, Number(trailer[1]), 60);
  // PDF 1.5+ 也能以间接对象表示交叉引用流。
  if (!/^xref\b|^\d+\s+\d+\s+obj\b/.test(entry)) invalid();
}

/** 返回纯文本文件的 UTF-8 文本，其他文件只检查容器，不生成第二份副本。 */
export function inspectAttachment(bytes, mimeType) {
  if (mimeType === 'text/plain' || mimeType === 'text/markdown') {
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { invalid(); }
    // 使用字符码排除二进制控制符；保留换行、制表和 Unicode 文本。
    if (!text.trim() || text.startsWith('%PDF-')) invalid();
    for (let i = 0; i < text.length; i++) {
      const n = text.charCodeAt(i);
      if ((n < 32 && n !== 9 && n !== 10 && n !== 13) || n === 127) invalid();
    }
    return { text };
  }
  const inspect = { 'image/jpeg': jpeg, 'image/png': png, 'image/webp': webp,
    'audio/wav': wav, 'audio/mpeg': mp3, 'application/pdf': pdf }[mimeType];
  if (!inspect) invalid();
  inspect(bytes);
  return {};
}
