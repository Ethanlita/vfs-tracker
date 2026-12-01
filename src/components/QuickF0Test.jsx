import React, { useState, useRef, useCallback, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext.jsx';
import { addEvent } from '../api';
import { PitchDetector } from 'pitchy';
import { createQuickSpeechVad, loadQuickSpeechVad } from '../audio/quickSpeechVad.js';
import captureModuleUrl from '../audio/quick-f0-worklet.js?url&no-inline';
import { classifyQuickF0Window, createQuickF0Measurement, quickF0WindowSize } from '../utils/quickF0Measurement.js';
import { AreaChart, Area, XAxis, YAxis, ResponsiveContainer, Tooltip } from 'recharts';
import { ensureAppError, PermissionError, StorageError, ValidationError } from '../utils/apiError.js';
import { ApiErrorNotice } from './ApiErrorNotice.jsx';
import { useDocumentMeta } from '../hooks/useDocumentMeta';
import { enqueuePendingEvent } from '../utils/pendingEvents.js';
import { usePwaUpdateBlocker } from '../hooks/usePwaUpdateBlocker.js';

/**
 * @en Convert frequency in Hz to the nearest equal-tempered note name.
 * @zh 将频率（Hz）转换为最接近的十二平均律音名。
 *
 * Single-path formula:
 * midi = round(69 + 12 * log2(f / 440))
 *
 * @param {number} frequency - Frequency in Hz.
 * @returns {string} Note name (e.g. A4). Returns '--' for invalid input.
 */
export const frequencyToNoteName = (frequency) => {
  if (!frequency || frequency <= 0) return '--';

  const A4 = 440;
  // 使用 C 系索引，避免 A 系数组与 MIDI 偏移常量混用导致错位。
  const noteNames = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const midi = Math.round(69 + 12 * Math.log2(frequency / A4));
  const noteIndex = ((midi % 12) + 12) % 12;
  const octave = Math.floor(midi / 12) - 1;

  return `${noteNames[noteIndex]}${octave}`;
};

const CustomTooltip = ({ active, payload }) => {
  if (active && Number.isFinite(payload?.[0]?.value)) {
    return (
      <div className="bg-gray-800 text-white p-2 rounded-md text-sm">
        {`F0: ${payload[0].value.toFixed(1)} Hz`}
      </div>
    );
  }
  return null;
};

const QuickF0Test = () => {
  // 设置页面 meta 标签
  useDocumentMeta({
    title: '快速基频测试',
    description: '实时测量您的基频（F0），通过可视化图表了解您的嗓音稳定性和音高范围。'
  });

  const navigate = useNavigate();
  const { user } = useAuth();

  const [status, setStatus] = useState('idle');
  const [error, setError] = useState(null);
  const [successMessage, setSuccessMessage] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const saveStateRef = useRef('idle');
  const navigationTimerRef = useRef(null);
  const mountedRef = useRef(true);
  const [currentF0, setCurrentF0] = useState(0);
  const [f0History, setF0History] = useState([]);
  const [result, setResult] = useState(null);
  const averageF0 = result?.averageF0 ?? null;
  const measurementRef = useRef(null);
  const speechVadRef = useRef(null);

  // 测量、结果确认和保存阶段都依赖当前页面内存中的采样结果。
  usePwaUpdateBlocker(status !== 'idle' || averageF0 !== null || isSaving, '快速基频测试');

  const audioContextRef = useRef(null);
  const captureNodeRef = useRef(null);
  const captureStartRef = useRef(null);
  const mediaStreamRef = useRef(null);
  const unbindTrackRef = useRef(null);
  const audioGenerationRef = useRef(0);

  /** 使待授权请求失效，并释放当前测量持有的全部音频资源。 */
  const cleanupAudio = useCallback(() => {
    audioGenerationRef.current += 1;
    speechVadRef.current?.close();
    speechVadRef.current = null;
    unbindTrackRef.current?.();
    unbindTrackRef.current = null;
    if (captureNodeRef.current) {
      captureNodeRef.current.port.onmessage = null;
      captureNodeRef.current.onprocessorerror = null;
      captureNodeRef.current.port.close();
      captureNodeRef.current.disconnect();
      captureNodeRef.current = null;
    }
    captureStartRef.current = null;
    if (audioContextRef.current) audioContextRef.current.onstatechange = null;
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach(track => track.stop());
      mediaStreamRef.current = null;
    }
    if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
      audioContextRef.current.close().catch(() => undefined);
    }
    audioContextRef.current = null;
  }, []);

  /** 音轨中断时浏览器可能继续输出零样点，保留此前片段并取消整段汇总。 */
  const finishMeasurement = useCallback((interruption = null) => {
    const measurement = measurementRef.current;
    if (audioContextRef.current && captureStartRef.current !== null) {
      measurement.finish(audioContextRef.current.currentTime - captureStartRef.current);
    }
    const speech = speechVadRef.current?.result();
    cleanupAudio();
    setStatus('finished');
    setCurrentF0(0);
    if (!measurement) return;
    const summary = measurement.result();
    if (speech) {
      const { intervals, ...speechMetrics } = speech;
      Object.assign(summary.measurement, speechMetrics);
      summary.speechIntervals = intervals;
    }
    if (interruption) {
      summary.averageF0 = null;
      summary.measurement.reliable = false;
      summary.interruption = interruption;
      setError(new ValidationError(interruption));
    } else if (summary.measurement.voicedSeconds === 0) {
      setError(new ValidationError('未检测到有效基频，请在安静环境中发声后重新测试。'));
    }
    setResult(summary);
    setF0History(measurement.chart());
  }, [cleanupAudio]);

  /** 启动独立测量；迟到的授权结果只能释放自身资源，不能接管新测量。 */
  const handleStart = useCallback(async () => {
    cleanupAudio();
    const generation = audioGenerationRef.current;
    // 新一轮测量有独立的保存状态，不受上轮成功后的延迟跳转影响。
    clearTimeout(navigationTimerRef.current);
    navigationTimerRef.current = null;
    saveStateRef.current = 'idle';
    setSaved(false);
    setStatus('recording');
    setError(null);
    setSuccessMessage('');
    setF0History([]);
    setResult(null);
    measurementRef.current = createQuickF0Measurement();
    setCurrentF0(0);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (generation !== audioGenerationRef.current || !mountedRef.current) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      mediaStreamRef.current = stream;
      const track = stream.getTracks()[0];
      const onTrackInterrupted = () => {
        if (generation === audioGenerationRef.current && mountedRef.current) {
          finishMeasurement('麦克风输入已中断，可查看中断前的测量片段。请重新测试后保存。');
        }
      };
      if (!track || track.muted || track.readyState === 'ended' || track.enabled === false) {
        onTrackInterrupted();
        return;
      }
      track.addEventListener?.('mute', onTrackInterrupted);
      track.addEventListener?.('ended', onTrackInterrupted);
      unbindTrackRef.current = () => {
        track.removeEventListener?.('mute', onTrackInterrupted);
        track.removeEventListener?.('ended', onTrackInterrupted);
      };
      const context = new (window.AudioContext || window.webkitAudioContext)();
      audioContextRef.current = context;
      if (context.state === 'suspended') await context.resume();
      if (generation !== audioGenerationRef.current || !mountedRef.current) return;
      const [, speechEngine] = await Promise.all([
        context.audioWorklet.addModule(captureModuleUrl), loadQuickSpeechVad(),
      ]);
      if (generation !== audioGenerationRef.current || !mountedRef.current) return;
      const size = quickF0WindowSize(context.sampleRate);
      const detector = PitchDetector.forFloat32Array(size);
      const node = new AudioWorkletNode(context, 'quick-f0-capture', {
        channelCount: 1, channelCountMode: 'explicit', numberOfInputs: 1, numberOfOutputs: 1,
        processorOptions: { windowSize: size },
      });
      captureNodeRef.current = node;
      const source = context.createMediaStreamSource(stream);
      const measurement = measurementRef.current;
      const started = context.currentTime;
      captureStartRef.current = started;
      const speechVad = createQuickSpeechVad(speechEngine, context.sampleRate, Math.round(started * context.sampleRate));
      speechVadRef.current = speechVad;
      let lastDisplay = -Infinity;
      node.port.onmessage = ({ data: { startFrame, samples } }) => {
        if (generation !== audioGenerationRef.current || !mountedRef.current) return;
        try {
          speechVad.addWindow(startFrame, samples);
        } catch {
          finishMeasurement('语音活动检测已中断，可查看此前的片段。请重新测试后保存。');
          return;
        }
        const [pitch, clarity] = detector.findPitch(samples, context.sampleRate);
        const windowResult = classifyQuickF0Window(samples, pitch, clarity);
        const start = startFrame / context.sampleRate - started;
        const end = (startFrame + samples.length) / context.sampleRate - started;
        measurement.addWindow(start, end, windowResult);
        // 音频窗口全部参与计算，限制 React 的绘图刷新频率。
        if (end - lastDisplay >= 0.1) {
          lastDisplay = end;
          setCurrentF0(windowResult.f0 ?? 0);
          setF0History(measurement.chart());
        }
      };
      node.onprocessorerror = () => {
        if (generation !== audioGenerationRef.current || !mountedRef.current) return;
        finishMeasurement('音频采样已中断，可查看中断前的测量片段。请重新测试后保存。');
      };
      context.onstatechange = () => {
        if (generation === audioGenerationRef.current && mountedRef.current && context.state !== 'running') {
          finishMeasurement('浏览器已暂停音频采样，可查看暂停前的测量片段。请重新测试后保存。');
        }
      };
      source.connect(node);
      // 处理器只采样，输出保持为零，接入目的节点不会回放麦克风声音。
      node.connect(context.destination);
    } catch (err) {
      if (generation !== audioGenerationRef.current || !mountedRef.current) return;

      const denied = err?.name === 'NotAllowedError' || err?.name === 'SecurityError';
      setError(denied
        ? new PermissionError('无法启动测试，请确认已授予麦克风权限。', { cause: err })
        : new ValidationError('无法启动音频采样，请检查麦克风，并使用支持音频采样的浏览器。', { cause: err }));
      setStatus('idle');
      cleanupAudio();
    }
  }, [cleanupAudio, finishMeasurement]);

  /**
   * 保存当前测量；同步引用阻止重复进入，失败允许重试，成功保持锁定直到重新测试。
   * @returns {Promise<void>} 完成一次在线保存或离线入队。
   */
  const handleSave = async () => {
    if (saveStateRef.current !== 'idle') return;
    if (!Number.isFinite(averageF0) || averageF0 <= 0 || !user?.userId) {
      setError(new ValidationError('无法保存，因为没有有效的测试结果或用户信息。'));
      return;
    }
    setIsSaving(true);
    saveStateRef.current = 'saving';
    setError(null);
    setSuccessMessage('');

    const eventData = {
      type: 'self_test',
      date: new Date().toISOString(),
      details: {
        appUsed: 'VFS Tracker Fast F0 Analysis Tool',
        fundamentalFrequency: averageF0,
        f0Measurement: result.measurement,
        sound: ['其他'],
        customSoundDetail: '通过快速基频测试自动记录',
        voicing: ['其他'],
        customVoicingDetail: '通过快速基频测试自动记录',
        notes: `快速基频测试，可信有声片段平均F0: ${averageF0.toFixed(2)} Hz`,
      },
    };

    try {
      const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine;

      if (isOnline) {
        await addEvent(eventData, { expectedUserId: user.userId });
        if (!mountedRef.current) return;
        saveStateRef.current = 'saved';
        setSaved(true);
        setSuccessMessage('事件已成功保存！2秒后将返回“我的”页面。');
        navigationTimerRef.current = setTimeout(() => navigate('/mypage'), 2000);
      } else {
        try {
          if (typeof localStorage === 'undefined') {
            throw new Error('当前环境不支持离线存储');
          }
          // 追加和同步清理共用跨标签页锁，不能覆盖同期新增的记录。
          await enqueuePendingEvent(eventData, user.userId);
          if (!mountedRef.current) return;
          saveStateRef.current = 'saved';
          setSaved(true);
          // 离线时保留测量页，避免跳入依赖身份恢复的个人页面。
          setSuccessMessage('已离线保存到当前账号，联网并登录该账号后可在“我的页面”同步。');
        } catch (storageError) {
          setError(new StorageError('离线保存失败，请检查浏览器存储权限或稍后再试。', { cause: storageError }));
        }
      }
    } catch (err) {

      setError(ensureAppError(err, {
        message: '保存事件时发生未知错误。',
        requestMethod: 'POST',
        requestPath: '/events'
      }));
    } finally {
      if (saveStateRef.current === 'saving') saveStateRef.current = 'idle';
      if (mountedRef.current) setIsSaving(false);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(navigationTimerRef.current);
      cleanupAudio();
    };
  }, [cleanupAudio]);

  const chartHistory = f0History;
  const hasValidResult = Number.isFinite(averageF0) && averageF0 > 0;

  return (
    <div className="container mx-auto px-4 sm:px-6 lg:px-8 py-6 max-w-4xl">
      {/* 窄屏按正常文档流排列返回按钮和标题，避免绝对定位互相遮挡。 */}
      <div className="mb-8 flex flex-col gap-4 text-center sm:flex-row sm:items-center">
        <button
          onClick={() => navigate(user?.userId && navigator.onLine ? '/mypage' : '/')}
          className="self-start shrink-0 bg-gray-200 hover:bg-gray-300 text-gray-800 px-4 py-2 rounded-lg font-semibold transition-colors duration-300"
        >
          &larr; 返回
        </button>
        <h1 className="text-3xl sm:text-4xl font-bold text-teal-600 sm:flex-1">快速基频测试</h1>
      </div>

      <div className="bg-white rounded-xl shadow-lg border border-gray-200 p-8 mb-8 flex flex-col items-center">
        <div className="w-full text-center mb-6">
          <p className="text-lg text-gray-600">当前基频</p>
          <p className="text-7xl font-bold text-teal-500 my-2">
            {status === 'recording' && currentF0 > 0 ? currentF0.toFixed(1) : '--'} <span className="text-3xl">Hz</span>
          </p>
          <p className="text-2xl text-gray-500 font-mono">
            {frequencyToNoteName(currentF0)}
          </p>
        </div>

        <p className="w-full text-center text-xs text-slate-500">最近采样的基频曲线 · 时间从本次录音开始计，空白为不可测区间</p>
        <div className="w-full h-48 rounded-lg flex items-center justify-center text-gray-500">
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={chartHistory} margin={{ top: 5, right: 20, left: -10, bottom: 5 }}>
              <defs>
                <linearGradient id="colorF0" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor="#14B8A6" stopOpacity={0.7}/>
                  <stop offset="95%" stopColor="#14B8A6" stopOpacity={0}/>
                </linearGradient>
              </defs>
              <XAxis type="number" dataKey="time" domain={['dataMin', 'dataMax']}
                tickFormatter={time => `${time.toFixed(1)}s`} tick={{ fontSize: 12 }} />
              <YAxis domain={[60, 350]} tick={{ fontSize: 12 }} />
              <Tooltip content={<CustomTooltip />} />
              <Area type="linear" connectNulls={false} dataKey="f0" stroke="#0D9488" strokeWidth={2} fill="url(#colorF0)" isAnimationActive={false} />
            </AreaChart>
          </ResponsiveContainer>
        </div>
      </div>

      {status === 'finished' && result && (
        <section className="bg-blue-50 border border-blue-200 rounded-lg p-6 mb-8">
          {hasValidResult ? (
            <div className="text-center">
              <h2 className="text-xl font-semibold text-blue-800">测试完成</h2>
              <p className="text-4xl font-bold text-blue-600 my-2">{averageF0.toFixed(2)} <span className="text-2xl">Hz</span></p>
              <p className="text-lg text-gray-700">可信有声片段平均基频</p>
            </div>
          ) : (
            <p className="font-semibold text-slate-800">
              {result.interruption ? '录音中断，本次不生成整段均值或趋势记录。' : '可测片段不足，本次不生成整段均值或趋势记录。'}
            </p>
          )}
          <p className="mt-3 text-sm text-slate-700">
            录音 {result.measurement.elapsedSeconds.toFixed(1)} 秒 · 有信号活动 {result.measurement.activeSeconds.toFixed(1)} 秒 ·
            估计语音 {result.measurement.speechSeconds?.toFixed(1) ?? '—'} 秒 ·
            可信有声 {result.measurement.voicedSeconds.toFixed(1)} 秒 · 采样缺失 {result.measurement.unobservedSeconds.toFixed(1)} 秒
          </p>
          <p className="mt-1 text-sm text-slate-700">
            覆盖率 {(100 * result.measurement.coverage).toFixed(0)}%。按可信有声时长占信号活动及缺失时长的比例计算。
            清音和噪声也可能触发活动检测，背景中的稳定音调也可能被识别为音高。至少需要 1 秒可信有声、75% 覆盖率才可保存。
          </p>
          {result.speechIntervals && (
            <details className="mt-3 text-sm">
              <summary className="cursor-pointer font-medium text-blue-800">查看估计语音时段</summary>
              <p className="mt-2">WebRTC 以 10 毫秒为窗估计是否有人说话，已分析 {result.measurement.speechAnalyzedSeconds.toFixed(2)} 秒。
                无基频的清辅音也可能属于语音。背景人声、音乐、降噪或很轻的声音可能造成误判。</p>
              <ol className="mt-1 max-h-36 overflow-auto">
                {result.speechIntervals.map(({start, end}) => (
                  <li key={start}>{start.toFixed(2)}–{end.toFixed(2)} 秒</li>
                ))}
              </ol>
            </details>
          )}
          {result.intervals.length > 0 && (
            <details className="mt-3 text-sm">
              <summary className="cursor-pointer font-medium text-blue-800">查看整段时间及可测片段</summary>
              <ol className="mt-2 max-h-48 space-y-1 overflow-auto">
                {result.intervals.map(interval => (
                  <li key={interval.start}>
                    {interval.start.toFixed(2)}–{interval.end.toFixed(2)} 秒 ·{' '}
                    {interval.kind === 'voiced' ? `可信有声 · ${interval.f0.toFixed(1)} Hz` :
                      { quiet: '低于活动门槛', unresolved: '有信号，音高不可靠', missing: '未采样' }[interval.kind]}
                  </li>
                ))}
              </ol>
            </details>
          )}
        </section>
      )}

      {(successMessage || error) && (
        <div className="w-full mb-8">
          {successMessage && (
            <div className="bg-green-50 border border-green-200 text-green-700 px-4 py-3 rounded-lg text-center">
              {successMessage}
            </div>
          )}
          {error && (
            <ApiErrorNotice
              error={error}
              onRetry={status === 'finished' && hasValidResult && user?.userId && !isSaving ? handleSave : undefined}
              retryLabel={status === 'finished' && hasValidResult ? '重试保存' : undefined}
            />
          )}
        </div>
      )}

      <div className="flex flex-wrap gap-4 justify-center">
        <button
          onClick={handleStart}
          disabled={status === 'recording' || isSaving}
          className="w-40 bg-gradient-to-r from-green-500 to-cyan-600 text-white px-6 py-3 rounded-lg font-semibold shadow-lg hover:from-green-600 hover:to-cyan-700 transition-all duration-300 transform hover:scale-105 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {status === 'finished' ? '重新测试' : '开始测试'}
        </button>
        <button
          onClick={() => finishMeasurement()}
          disabled={status !== 'recording' || isSaving}
          className="w-40 bg-gradient-to-r from-red-500 to-orange-600 text-white px-6 py-3 rounded-lg font-semibold shadow-lg hover:from-red-600 hover:to-orange-700 transition-all duration-300 transform hover:scale-105 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          停止测试
        </button>
        <button
          onClick={handleSave}
          disabled={status !== 'finished' || !hasValidResult || !user?.userId || isSaving || saved}
          className="w-40 bg-gradient-to-r from-blue-500 to-indigo-600 text-white px-6 py-3 rounded-lg font-semibold shadow-lg hover:from-blue-600 hover:to-indigo-700 transition-all duration-300 transform hover:scale-105 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {isSaving ? '保存中...' : saved ? '已保存' : '保存结果'}
        </button>
      </div>
      {!user?.userId && (
        <p className="mt-4 text-center text-sm text-gray-600" role="status">
          可直接进行本地测试。当前未登录，结果仅保留在本页；保存到账号需联网登录后重新测试。
        </p>
      )}
    </div>
  );
};

export default QuickF0Test;
