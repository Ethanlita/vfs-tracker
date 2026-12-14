import { afterEach, describe, expect, it, vi } from 'vitest';
import { analyzeVoiceSampleInWorker } from '../../src/utils/voiceAssistantAcousticsClient.js';

describe('local voice analysis worker ownership', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('releases a running worker on cancellation and preserves the original audio', async () => {
    let instance;
    class FakeWorker {
      terminate = vi.fn();
      postMessage = vi.fn();
      constructor() { instance = this; }
    }
    vi.stubGlobal('Worker', FakeWorker);
    const controller = new AbortController();
    const samples = Float32Array.of(0.25, 0.2);
    const pending = analyzeVoiceSampleInWorker(samples, 16000, 'map', {}, controller.signal);
    expect(instance.postMessage).toHaveBeenCalledWith({ samples, sampleRate: 16000, materialId: 'map', options: {} });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(instance.terminate).toHaveBeenCalledOnce();
    expect(samples.byteLength).toBe(8);
  });

  it('后台模型报告进度时继续等待最终结果', async () => {
    let worker;
    vi.stubGlobal('Worker', class {
      constructor() { worker = this; }
      terminate = vi.fn();
      postMessage = vi.fn();
    });
    const progress = vi.fn();
    const pending = analyzeVoiceSampleInWorker(new Float32Array(1600), 16000, 'map',
      {refine:{mode:'cached'}}, undefined, progress);
    worker.onmessage({data:{progress:'正在本机对齐'}});
    expect(progress).toHaveBeenCalledWith('正在本机对齐');
    expect(worker.terminate).not.toHaveBeenCalled();
    worker.onmessage({data:{ok:true, result:{materialId:'map'}}});
    await expect(pending).resolves.toEqual({materialId:'map'});
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('returns the same versioned result when browser workers are unavailable', async () => {
    vi.stubGlobal('Worker', undefined);
    const data = await analyzeVoiceSampleInWorker(new Float32Array(1600), 16000, 'free');
    expect(data).toMatchObject({ materialId: 'free', quality: { usable: false } });
    const controller = new AbortController();
    controller.abort();
    await expect(analyzeVoiceSampleInWorker(new Float32Array(), 16000, 'a', {}, controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
  });
});
