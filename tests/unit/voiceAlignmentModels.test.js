// @vitest-environment node
/** @file 本机字界模型：用极小的固定字节测试缓存和校验，测试期间禁止访问真实下载地址。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { alignmentCacheState, alignmentModels, clearAlignmentModels, loadAlignmentModel } from '../../src/audio/voiceAlignmentModels.js';
import { alignmentPcm, alignmentTargets, charsiuDecode, charsiuInput, qwenDecode, qwenFeatures } from '../../src/audio/voiceAlignmentFeatures.js';
import { VOICE_MATERIALS } from '../../src/utils/voiceAssistantAcoustics.js';

const model = {
  name:'small.onnx', label:'本地测试', url:'https://example.invalid/small.onnx', size:3,
  hash:'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
};

describe('只有明确选择下载才请求权重', () => {
  let entries;
  beforeEach(() => {
    entries = new Map();
    const cache = {
      keys:async () => Array.from(entries.keys(), path => new Request('https://example.invalid' + path)),
      put:async (path,response) => entries.set(path, response),
      match:async path => entries.get(path)?.clone(),
      delete:async path => entries.delete(path),
    };
    vi.stubGlobal('caches',{has:async () => true, open:async () => cache, delete:async () => entries.clear()});
    vi.stubGlobal('fetch',vi.fn());
  });
  afterEach(() => vi.unstubAllGlobals());

  it('两份指定模型均就绪才自动增强，清除后恢复未启用状态', async () => {
    entries.set('/_voice-models/' + alignmentModels.qwen.hash, new Response());
    expect(await alignmentCacheState()).toEqual({ready:false,stored:true});
    entries.set('/_voice-models/' + alignmentModels.charsiu.hash, new Response());
    expect(await alignmentCacheState()).toEqual({ready:true,stored:true});
    await clearAlignmentModels();
    expect(await alignmentCacheState()).toEqual({ready:false,stored:false});
    await expect(loadAlignmentModel(model,{mode:'cached'},vi.fn())).rejects.toThrow('缓存不完整');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('本机文件先校验再缓存，缓存内容损坏时删除且不自动联网', async () => {
    const file = new File(['abc'],model.name);
    const bytes = await loadAlignmentModel(model,{mode:'files',files:[file]},vi.fn());
    expect(await loadAlignmentModel(model,{mode:'cached'},vi.fn())).toEqual(bytes);
    entries.set('/_voice-models/' + model.hash, new Response('bad'));
    await expect(loadAlignmentModel(model,{mode:'cached'},vi.fn())).rejects.toThrow('校验失败');
    expect(entries.size).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('下载只请求固定地址，拒绝过大或错误文件，缓存不可用时仍可单次运行', async () => {
    fetch.mockResolvedValueOnce(new Response('abcd')).mockResolvedValueOnce(new Response('abd'))
      .mockResolvedValueOnce(new Response('abc'));
    const load = () => loadAlignmentModel(model,{mode:'download'},vi.fn());
    await expect(load()).rejects.toThrow('下载中断');
    await expect(load()).rejects.toThrow('校验失败');
    expect(entries.size).toBe(0);
    vi.stubGlobal('caches',undefined);
    await expect(load()).resolves.toEqual(Uint8Array.of(97,98,99));
    expect(fetch).toHaveBeenCalledWith(model.url,expect.objectContaining({
      credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',
    }));
  });
});

describe('对齐输入和时间轴', () => {
  it('覆盖所有固定语料，保留重复字和无效时间格的独立位置', () => {
    for (const m of VOICE_MATERIALS.filter(m => m.kind === 'sentence')) {
      const {phones} = alignmentTargets(m.syllables, 100);
      expect([...new Set(phones.map(p => p.word))]).toHaveLength(m.syllables.length);
    }
    expect(() => alignmentTargets([{char:'外'}],100)).toThrow(RangeError);
    const {ids,phones} = alignmentTargets([{char:'他'},{char:'他'}],100);
    const data = new Float32Array(ids.length * 5000);
    const ticks = [1,3,3,3];
    ids.forEach((id,i) => { if (id === 151705) data[i*5000+ticks.shift()] = 1; });
    expect(qwenDecode({dims:[1,ids.length,5000],data},ids)).toEqual([80,240,240,240]);
    const scores = new Float32Array(8 * 210);
    for (let n = 0; n < 8; n++) scores[n*210 + phones[Math.floor(n/2)].id] = 10;
    expect(charsiuDecode({dims:[8,210],data:scores},phones)).toEqual([[0,.04,'他'],[.04,.08,'他']]);
  });

  it('重采样后在独立副本上处理两种输入，短录音首尾无非有限值', () => {
    const signal = Float32Array.from({length:4800}, (_,i) => .15 * Math.sin(i * .03));
    const original = signal.slice();
    const pcm = alignmentPcm(signal,48000);
    expect(pcm).toHaveLength(1600);
    expect(charsiuInput(pcm).every(Number.isFinite)).toBe(true);
    const {features,frames} = qwenFeatures(pcm);
    expect(frames).toBe(10);
    expect(features).toHaveLength(1280);
    expect(features.every(Number.isFinite)).toBe(true);
    expect(signal).toEqual(original);
    expect(() => alignmentPcm(signal,192000)).toThrow(RangeError);
  });
});
