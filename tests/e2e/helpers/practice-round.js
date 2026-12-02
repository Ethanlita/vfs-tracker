import { expect } from '@playwright/test';

function makeWav(pitch) {
  const rate = 16000;
  const bytes = Buffer.alloc(44 + rate * 2);
  bytes.write('RIFF', 0); bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate * 2, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36); bytes.writeUInt32LE(bytes.length - 44, 40);
  for (let i = 0; i < rate; i++) bytes.writeInt16LE(Math.round(6500 * Math.sin(2 * Math.PI * pitch * i / rate)), 44 + 2 * i);
  return { name: 'take.wav', mimeType: 'audio/wav', buffer: bytes };
}

export async function prepareImportedRound(lab) {
  const slots = lab.locator('.take-card');
  for (const [i, hz] of [[0, 180], [1, 195]]) {
    const slot = slots.nth(i);
    await slot.locator('input[type=file]').setInputFiles(makeWav(hz));
    const confirm = slot.getByRole('button', { name: '确认目标区间' });
    await expect(confirm).toBeDisabled();
    await slot.getByLabel('起点').press('ArrowRight');
    await slot.getByLabel('终点').press('ArrowLeft');
    await slot.getByRole('button', { name: '回听区间' }).click();
    await confirm.click();
    await expect(slot.getByRole('img', { name: /基频曲线/ })).toBeVisible();
  }
  await lab.getByLabel('哪遍更喜欢？').selectOption('B');
  await lab.getByLabel('与想要的声音相比').selectOption('closer');
  await lab.getByLabel('这次费力吗？').selectOption('easy');
}

export async function completeImportedRound(lab) {
  await prepareImportedRound(lab);
  await lab.getByRole('button', { name: '完成本轮，给我反馈' }).click();
}
