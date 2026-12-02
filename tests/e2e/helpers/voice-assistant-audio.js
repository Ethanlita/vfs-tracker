import { expect } from '@playwright/test';

/** 生成间隔明显、频率各异的十个声音用于验证录入／对齐流程，无需真人录音。 */
function markedAudio() {
  const rate = 16000;
  const duration = 2.30;
  const count = Math.round(duration * rate);
  const wav = Buffer.alloc(44 + count * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(count * 2, 40);
  for (let k = 0; k < 10; k++) {
    const first = Math.round((0.10 + k * 0.21) * rate);
    const hz = 155 + 7 * k;
    for (let j = 0; j < Math.round(0.15 * rate); j++) {
      const t = j / rate;
      const fade = Math.min(1, t / 0.025, (0.15 - t) / 0.025);
      const amp = 0.20 * Math.sin(2 * Math.PI * hz * t) + 0.04 * Math.sin(4 * Math.PI * hz * t);
      wav.writeInt16LE(Math.round(32767 * amp * fade), 44 + 2 * (first + j));
    }
  }
  return { name: 'wuxi-ten-syllables.wav', mimeType: 'audio/wav', buffer: wav };
}

/** 在已打开的一句话嗓音分析中走完整的导入、候选区间、回听、校准和复算流程。 */
export async function verifyAssistantSyllables(page) {
  const skill = page.getByRole('region', { name: '本轮声音任务' });
  await skill.getByLabel('导入同一材料的录音').setInputFiles(markedAudio());
  await expect(skill.getByRole('heading', { name: '本轮实测' })).toBeVisible({ timeout: 20000 });
  await expect(skill.getByRole('button', { name: /^试听第/ })).toHaveCount(10);
  await skill.getByRole('button', { name: '试听第 10 字 江' }).click();
  await expect(skill.getByRole('button', { name: '试听第 10 字 江' })).toHaveAttribute('aria-pressed', 'true');
  await skill.getByRole('button', { name: '手动校准字界' }).click();
  await skill.getByRole('spinbutton', { name: '第1字开始秒' }).fill('0.11');
  await skill.getByRole('button', { name: '确认字界并重新计算' }).click();
  await expect(skill.getByText('已手动标记每个字。')).toBeVisible({ timeout: 20000 });
  await skill.getByRole('button', { name: '试听第 1 字 他' }).click();
  await expect(skill.getByText(/「他」0\.11/)).toBeVisible();
}
