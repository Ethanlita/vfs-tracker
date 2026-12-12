import { useCallback, useEffect, useRef, useState } from 'react';
import { createTemporaryAudioContext, getSharedAudioContext } from '../utils/audioContextManager.js';

/** 将本机录音解码成声学分析和波形编辑共用的单声道采样。 */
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

  /** 逐项调度独立片段，连读组只播一次。取消、切换录音或重新选字时清除后续调度。 */
  async function playSequence(units, onSelect) {
    stop();
    if (!blob || !units.length || units.some(unit => !(unit.endSec > unit.startSec))) return;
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
      function playUnit(index) {
        if (current !== generation.current) return;
        const {startSec, endSec, wordIndex} = units[index];
        const node = context.createBufferSource();
        node.buffer = buffer.current;
        node.connect(context.destination);
        node.onended = () => {
          node.disconnect();
          if (source.current !== node) return;
          source.current = null;
          if (index + 1 < units.length) playUnit(index + 1);
          else setPlaying(false);
        };
        node.start(index ? context.currentTime + 0.35 : 0, startSec, endSec - startSec);
        source.current = node;
        onSelect?.(wordIndex);
      }
      playUnit(0);
      setPlaying(true);
    } catch {
      if (current === generation.current) {
        stop();
        onError('浏览器未能播放这段声音，可使用播放器重试。');
      }
    }
  }
  function play(startSec, endSec) {
    return playSequence([{startSec, endSec}]);
  }
  return { prepare, play, playSequence, stop, playing };
}
