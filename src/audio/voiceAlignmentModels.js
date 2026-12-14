/** @file 仅管理两个固定版本的公开权重。缓存按内容寻址，所有读入路径均先核验长度与 SHA-256。 */
const cacheName = 'vfs-mandarin-align-v1';
export const alignmentModels = {
  charsiu: {
    label: 'Charsiu', name: 'model_quantized.onnx', size: 40495306,
    hash: '9576125f4d11af4239185502b695ed09629b7825b0115dfe1f2dcf222194c35d',
    url: 'https://huggingface.co/mnaoizyyy/charsiu-js-models/resolve/d22b7e9b99d5fb2bed3e10fa8014917c2a4403dd/zh_w2v2_tiny_fc_10ms/model_quantized.onnx',
  },
  qwen: {
    label: 'Qwen3', name: 'model_q4.onnx', size: 1048397349,
    hash: '59b528896d70b34e57838e160d16d5f7cfc02d86c7c6ad46cdc57c25c15497b7',
    url: 'https://huggingface.co/valoomba/Qwen3-ForcedAligner-0.6B-ONNX/resolve/261c9ed100c1b18a4a1fbc488e05625dc9a4ae5c/onnx/model_q4.onnx',
  },
};

const key = model => '/_voice-models/' + model.hash;

/** 只读缓存目录。自动增强不允许重新请求模型。 */
export async function alignmentCacheState() {
  try {
    if (await caches.has(cacheName)) {
      const cache = await caches.open(cacheName);
      const paths = (await cache.keys()).map(request => new URL(request.url).pathname);
      const ready = Object.values(alignmentModels).every(model => paths.includes(key(model)));
      return { ready, stored: paths.length > 0 };
    }
  } catch {
    // 隐私窗口可能禁用缓存，仍可显式启用一次。
  }
  return {ready:false, stored:false};
}

/** 释放本站的字界模型空间，其他离线资源独立管理。 */
export async function clearAlignmentModels() {
  await caches.delete(cacheName);
}

/** 下载时按实际收到的字节数限制大小，即使重定向后的响应没有 Content-Length。 */
async function download(model, progress) {
  progress('正在连接 ' + model.label + '…');
  try {
    const response = await fetch(model.url, {
      credentials:'omit', referrerPolicy:'no-referrer', cache:'no-store', signal:AbortSignal.timeout(900000),
    });
    if (!response.ok || !response.body) throw Error();
    let bytes = 0, percent = -1;
    const stream = response.body.pipeThrough(new TransformStream({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > model.size) throw Error();
        const next = Math.floor(100 * bytes / model.size);
        if (next !== percent) progress('下载 ' + model.label + ' · ' + next + '%');
        percent = next;
        controller.enqueue(chunk);
      },
    }));
    return await new Response(stream).blob();
  } catch {
    throw Error(model.label + ' 下载中断，请重试或选择本机模型文件。');
  }
}

/**
 * 只在用户选择下载时联网。导入的文件与下载内容共用校验，缓存只写入已核对的权重。
 * @param {object} model 固定模型描述
 * @param {{mode:string,files?:File[]}} request 本轮启用方式
 * @param {Function} progress 进度回调
 */
export async function loadAlignmentModel(model, request, progress) {
  let cache;
  let cached;
  try {
    cache = await caches.open(cacheName);
    if (request.mode !== 'files') cached = await cache.match(key(model));
  } catch {
    // 缓存不可用时仍允许本次显式下载或从本机文件读取。
  }
  let file;
  if (cached) file = await cached.blob();
  else if (request.mode === 'files') file = request.files.find(item => item.name === model.name);
  else if (request.mode === 'download') file = await download(model, progress);
  else throw Error('模型缓存不完整，请重新启用混合字界。');
  progress('校验 ' + model.label + '…');
  if (file?.size === model.size) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    if (Array.from(digest, byte => byte.toString(16).padStart(2,'0')).join('') === model.hash) {
      if (!cached && cache) {
        try {
          await cache.put(key(model), new Response(file));
        } catch {
          // 空间不足不影响已校验的本次推理。
        }
      }
      return bytes;
    }
  }
  if (cached) await cache.delete(key(model));
  throw Error(model.name + ' 校验失败，请检查文件版本或重新下载。');
}
