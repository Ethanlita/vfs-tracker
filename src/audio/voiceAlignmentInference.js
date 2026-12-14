/** @file 仅由用户启用的分析 Worker 按需加载。模型依次运行并释放，主线程保有原始音轨。 */
import * as ort from 'onnxruntime-web/wasm';
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import { alignmentModels, loadAlignmentModel } from './voiceAlignmentModels.js';
import { alignmentPcm, alignmentTargets, charsiuDecode, charsiuInput, qwenDecode, qwenFeatures } from './voiceAlignmentFeatures.js';

ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = { wasm: new URL(wasmUrl, self.location.href).href };

/** 两个模型分别装载，禁止跨录音复用音频张量。 */
async function infer(model, request, progress, feeds, decode) {
  const bytes = await loadAlignmentModel(model, request, progress);
  progress(model.label + ' 正在本机对齐…');
  let session;
  try {
    session = await ort.InferenceSession.create(bytes, {
      executionProviders: ['wasm'], graphOptimizationLevel:'basic',
      extra:{ session:{ disable_prepacking:'1' } },
    });
    const {logits} = await session.run(feeds);
    return decode(logits);
  } catch {
    throw Error(model.label + ' 未能完成本机对齐，可继续回听或手动校准。');
  } finally {
    await session?.release();
  }
}

/** 在原音的 16 kHz 副本上得到逐字时间。Qwen3 保留原始音量，Charsiu 使用局部均衡。 */
export async function alignRecording(samples, rate, material, request, progress) {
  const pcm = alignmentPcm(samples, rate);
  const {features, frames} = qwenFeatures(pcm);
  const {phones, ids} = alignmentTargets(material.syllables, frames);
  const charsiuWords = await infer(alignmentModels.charsiu, request, progress, {
    input_values:new ort.Tensor('float32', charsiuInput(pcm), [1, pcm.length]),
  }, logits => charsiuDecode(logits, phones));
  const qwenMs = await infer(alignmentModels.qwen, request, progress, {
    input_ids:new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]),
    input_features:new ort.Tensor('float32', features, [1, 128, frames]),
    attention_mask:new ort.Tensor('int64', new BigInt64Array(ids.length).fill(1n), [1, ids.length]),
    feature_attention_mask:new ort.Tensor('int32', new Int32Array(frames).fill(1), [1, frames]),
  }, logits => qwenDecode(logits, ids));
  return {charsiuWords, qwenMs};
}
