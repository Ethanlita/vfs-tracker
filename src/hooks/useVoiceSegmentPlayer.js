import { useCallback, useEffect, useRef, useState } from 'react';
import { createTemporaryAudioContext, getSharedAudioContext } from '../utils/audioContextManager.js';

/** 将录音或本机导入文件解码成声学分析和波形编辑共用的单声道采样。 */
export async function decodeMono(blob) {
  if (!blob.size || blob.size > 32 * 1024 * 1024) throw Error('这次录音无效或超过 32 MB，请重新录制。');
  const { context, close } = createTemporaryAudioContext();
  try {
    const buffer = await context.decodeAudioData(await blob.arrayBuffer());
    if (buffer.duration > 60) throw Error('这次录音超过 60 秒，请缩短后重新录制。');
    const pcm = new Float32Array(buffer.length);
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
      const data = buffer.getChannelData(channel);
      for (let n = 0; n < data.length; n++) pcm[n] += data[n] / buffer.numberOfChannels;
    }
    return { pcm, rate: buffer.sampleRate };
  } finally { await close(); }
}

/** 复用本轮解码与播放缓冲，用 Web Audio 精确截取选段，独立于整段播放器的进度。 */
export function useVoiceSegmentPlayer(blob, playerRef, onError) {
  const [playing, setPlaying] = useState(false);
  const decoded = useRef(null);
  const buffer = useRef(null);
  const source = useRef(null);
  const generation = useRef(0);
  const prepare = useCallback(() => {
    if (!decoded.current) {
      const request = decodeMono(blob).catch(error => {
        if (decoded.current === request) decoded.current = null;
        throw error;
      });
      decoded.current = request;
    }
    return decoded.current;
  }, [blob]);

  const stop = useCallback(() => {
    generation.current++;
    if (source.current) {
      source.current.onended = null;
      source.current.stop();
      source.current.disconnect();
      source.current = null;
    }
    setPlaying(false);
  }, []);
  useEffect(() => () => {
    stop();
    decoded.current = null;
    buffer.current = null;
  }, [blob, stop]);

  async function play(start, end) {
    stop();
    if (!blob || end <= start) return;
    const current = generation.current;
    try {
      onError('');
      playerRef.current?.pause();
      const context = getSharedAudioContext();
      // 在点击的同步调用栈中恢复音频，尤其是首次回听时还需要异步解码。
      const [{ pcm, rate }] = await Promise.all([prepare(), context.state === 'suspended' ? context.resume() : undefined]);
      if (current !== generation.current) return;
      if (!buffer.current) {
        buffer.current = context.createBuffer(1, pcm.length, rate);
        buffer.current.copyToChannel(pcm, 0);
      }
      const node = context.createBufferSource();
      node.buffer = buffer.current;
      node.connect(context.destination);
      node.onended = () => {
        node.disconnect();
        if (source.current === node) { source.current = null; setPlaying(false); }
      };
      node.start(0, start, end - start);
      source.current = node;
      setPlaying(true);
    } catch {
      if (current === generation.current) {
        stop();
        onError('浏览器未能播放这段声音，可使用播放器重试。');
      }
    }
  }
  return { prepare, play, stop, playing };
}
