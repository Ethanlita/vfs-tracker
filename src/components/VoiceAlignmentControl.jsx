import { useEffect, useState } from 'react';
import { alignmentCacheState, alignmentModels, clearAlignmentModels } from '../audio/voiceAlignmentModels.js';
import { canRefineAlignment } from '../utils/voiceHybridAlignment.js';

/** 固定短句的本机增强入口。首次联网须点选下载，也可直接选择已下载的两个模型。 */
export default function VoiceAlignmentControl({row, decoded, disabled, progress, error, onCancel, onEdit}) {
  const [cache, setCache] = useState(null);
  const [message, setMessage] = useState('');
  const [clearing, setClearing] = useState(false);
  const {analysis} = row;
  const eligible = canRefineAlignment(analysis);
  const hybrid = analysis.alignment.hybrid;

  useEffect(() => {
    if (progress) return;
    let live = true;
    alignmentCacheState().then(state => { if (live) setCache(state); });
    return () => { live = false; };
  }, [progress, row.id]);

  /** 手动重试始终沿用当前录音及时间轴。 */
  async function run(mode, files) {
    setMessage('');
    if (files && !Object.values(alignmentModels).every(model =>
      files.some(file => file.name === model.name && file.size === model.size))) {
      setMessage('请同时选择 model_quantized.onnx 和 model_q4.onnx，并检查文件大小。');
      return;
    }
    try {
      await onEdit(row, {refine:{mode, files}}, decoded);
    } catch (e) {
      setMessage(e.message);
    }
  }

  /** 清理缓存只影响之后的录音。 */
  async function clear() {
    setClearing(true);
    try {
      await clearAlignmentModels();
      setCache({stored:false, ready:false});
      setMessage('已清除字界模型。');
    } catch {
      setMessage('未能清除模型，请检查浏览器的存储权限。');
    } finally {
      setClearing(false);
    }
  }

  if (progress) return <div className="flex items-center justify-between gap-2 rounded-xl bg-pink-50 p-3 text-sm">
    <span role="status">{progress}</span>
    <button type="button" className="shrink-0 font-semibold text-pink-800" onClick={onCancel}>取消增强</button>
  </div>;
  if (!eligible && !hybrid && !cache?.stored && !message) return null;
  const ready = cache?.ready;
  const locked = disabled || !decoded || clearing;
  return <section aria-label="混合字界" className="space-y-2 rounded-xl border border-pink-100 bg-white/80 p-3 text-sm">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong>{hybrid ? '已用混合字界' : eligible ? '连读字界增强' : '本机字界模型'}</strong>
      {eligible && <button type="button" disabled={locked || cache === null}
        className="rounded-full bg-pink-700 px-3 py-1.5 font-medium text-white hover:bg-pink-800 disabled:opacity-50"
        onClick={() => run(ready ? 'cached' : 'download')}>
        {ready ? '使用本机模型' : '下载并启用 · 约 1.1 GB'}
      </button>}
    </div>
    {hybrid && <p className="text-gray-600">{analysis.alignment.method === 'local-hybrid-v1' ?
      '已按原音重新计算逐字测量。' : '模型未找到足够可靠的新切点，保留原分段。'}</p>}
    {eligible && !ready && <p className="text-gray-600">
      用两个模型核对连读位置。首次从 Hugging Face 下载并缓存在浏览器，之后遇到连读自动使用。建议用电脑和 Wi-Fi，录音留在本机。
    </p>}
    {eligible && !ready && <details>
      <summary className="cursor-pointer text-pink-800">使用已下载的模型</summary>
      <label className="mt-2 block break-words">同时选择 model_quantized.onnx 和 model_q4.onnx
        <input type="file" multiple accept=".onnx" disabled={locked} className="mt-1 block w-full min-w-0"
          onChange={event => {
            const files = Array.from(event.target.files);
            event.target.value = '';
            if (files.length) run('files', files);
          }}/>
      </label>
    </details>}
    {cache?.stored && <div className="flex flex-wrap items-center gap-x-3 text-xs text-gray-600">
      <span>{ready ? '已缓存 · 遇到连读自动增强' : '已缓存部分模型'}</span>
      <button type="button" disabled={disabled || clearing} onClick={clear} className="underline">清除模型缓存</button>
    </div>}
    {(message || (eligible && error)) && <p role="status" className="text-amber-800">{message || error}</p>}
  </section>;
}
