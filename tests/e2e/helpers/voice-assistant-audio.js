import { expect } from '@playwright/test';
import { rehearsalWave } from '../../browser/voice-assistant-preview/rehearsal-wave.mjs';

// A deterministic synthetic microphone feeds the normal MediaRecorder and WAV conversion.
export async function recordTones(page, work, count, options) {
  return recordWave(page, work, rehearsalWave(count, options));
}

/** 从已知时钟的 WAV 经正式麦克风录制流程输入，供有间隔和连读两类信号共用。 */
export async function recordWave(page, work, bytes) {
  const fixture = await page.evaluateHandle(async data => {
    const context = new AudioContext();
    const signal = context.createBufferSource();
    signal.buffer = await context.decodeAudioData(Uint8Array.from(atob(data), c => c.charCodeAt(0)).buffer);
    const destination = context.createMediaStreamDestination();
    signal.connect(destination);
    const devices = navigator.mediaDevices;
    const original = devices.getUserMedia;
    devices.getUserMedia = async () => {
      await context.resume();
      return destination.stream;
    };
    return {
      play() {
        return new Promise(resolve => {
          signal.onended = () => resolve();
          signal.start();
        });
      },
      async close() {
        devices.getUserMedia = original;
        destination.stream.getTracks().forEach(track => track.stop());
        await context.close();
      },
    };
  }, Buffer.from(bytes).toString('base64'));
  try {
    const player = work.getByLabel('回放本次录音').first();
    const old = await player.count() ? await player.getAttribute('src') : null;
    await work.getByRole('button', { name:'开始录音', exact:true }).click();
    const stop = work.getByRole('button', { name:'停止录音且继续', exact:true });
    await expect(stop).toBeVisible();
    await fixture.evaluate(mic => mic.play());
    await stop.click();
    if (old) await expect(player).not.toHaveAttribute('src', old);
    await expect(work.getByRole('heading', { name:'本轮实测' }).first()).toBeVisible({ timeout:20000 });
  } finally {
    await fixture.evaluate(mic => mic.close());
    await fixture.dispose();
  }
}

/** 在已打开的一句话嗓音分析中走完整的录音、候选区间、回听、校准和复算流程。 */
export async function verifyAssistantSyllables(page) {
  const skill = page.getByRole('region', { name: '本轮声音任务' });
  await recordTones(page, skill, 10);
  await expect(skill.getByRole('button', { name: /^试听第/ })).toHaveCount(10);
  await skill.getByRole('button', { name: '试听第 10 字 江' }).click();
  await expect(skill.getByRole('button', { name: '试听第 10 字 江' })).toHaveAttribute('aria-pressed', 'true');
  await expect(skill.getByRole('button', { name: '手动校准字界' })).toHaveCount(0);
  const timeline = skill.getByRole('figure', { name:'本次录音的波形与字界' });
  await expect(timeline.locator('.vc-wave-word')).toHaveCount(10);
  await skill.getByText('核对这个字的范围', { exact:true }).click();
  await skill.getByRole('button', { name: '核对或调整字界' }).click();
  await skill.getByRole('button', { name: '标记第 1 字 他' }).click();
  await skill.getByText('精确输入秒数', { exact:true }).click();
  await skill.getByRole('spinbutton', { name: '第1字开始秒' }).fill('0.11');
  await skill.getByRole('button', { name: '确认字界并重新计算' }).click();
  await expect(skill.getByText('已手动标记每个字。')).toBeVisible({ timeout: 20000 });
  // 记录真实 Web Audio 调度参数，保留实际播放与片段终止行为。
  const schedule = await page.evaluateHandle(() => {
    const prototype = AudioBufferSourceNode.prototype;
    const original = prototype.start;
    const calls = [];
    prototype.start = function (...args) {
      calls.push(args);
      return original.apply(this, args);
    };
    return { calls, restore() { prototype.start = original; } };
  });
  try {
    const whole = skill.getByLabel('回放本次录音');
    const before = await whole.evaluate(player => player.currentTime);
    await skill.getByRole('button', { name: '试听第 1 字 他' }).click();
    const detail = skill.getByRole('region', { name:'「他」的测量' }).getByText(/^0\.11–[\d.]+ 秒$/);
    await expect(detail).toBeVisible();
    const end = Number((await detail.innerText()).match(/–([\d.]+) 秒/)[1]);
    await expect.poll(() => schedule.evaluate(probe => probe.calls.length)).toBe(1);
    const [, offset, duration] = await schedule.evaluate(probe => probe.calls[0]);
    expect(offset).toBeCloseTo(0.11, 4);
    expect(duration).toBeGreaterThan(0);
    // 字界说明按百分之一秒显示；播放使用原始未截短的区间。
    expect(Math.abs(offset + duration - end)).toBeLessThanOrEqual(0.0051);
    expect(await whole.evaluate(player => player.currentTime)).toBe(before);
  } finally {
    await schedule.evaluate(probe => probe.restore());
    await schedule.dispose();
  }
}
