import { expect } from '@playwright/test';
import { rehearsalWave } from '../../browser/voice-assistant-preview/rehearsal-wave.mjs';

// A deterministic synthetic microphone feeds the normal MediaRecorder and WAV conversion.
export async function recordTones(page, work, count) {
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
  }, Buffer.from(rehearsalWave(count)).toString('base64'));
  try {
    await work.getByRole('button', { name:'开始录音', exact:true }).click();
    const stop = work.getByRole('button', { name:'停止录音且继续', exact:true });
    await expect(stop).toBeVisible();
    await fixture.evaluate(mic => mic.play());
    await stop.click();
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
  await skill.getByRole('button', { name: '手动校准字界' }).click();
  await skill.getByRole('button', { name: '标记第 1 字 他' }).click();
  await skill.getByText('精确输入秒数', { exact:true }).click();
  await skill.getByRole('spinbutton', { name: '第1字开始秒' }).fill('0.11');
  await skill.getByRole('button', { name: '确认字界并重新计算' }).click();
  await expect(skill.getByText('已手动标记每个字。')).toBeVisible({ timeout: 20000 });
  await skill.getByRole('button', { name: '试听第 1 字 他' }).click();
  await expect(skill.getByText(/「他」0\.11/)).toBeVisible();
}
