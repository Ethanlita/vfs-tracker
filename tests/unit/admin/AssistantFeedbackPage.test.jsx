import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import AssistantFeedbackPage from '../../../src/admin/components/AssistantFeedbackPage.jsx';

const { sts } = vi.hoisted(() => ({ sts: { config: {
  region: async () => 'us-east-1',
  credentials: async () => ({ accessKeyId: 'DUMMY-REVIEWER', secretAccessKey: 'synthetic-key-for-signing-only' }),
} } }));
vi.mock('../../../src/admin/contexts/AWSClientContext', () => ({
  useAWSClients: () => ({ clients: { sts }, adminInfo: { arn: 'reviewer' } }),
}));
afterEach(() => vi.unstubAllGlobals());

it('shows the selected practice card and its submitted boundary diagnostics', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ items: [{
    key: 'card', submittedAt: '2026-12-01', rating: 1, text: '请查这次校准',
    practiceCard: { title: '一句话嗓音分析', stage: 'boundary-editor', alignmentStatus: 'unavailable',
      candidateBoundaryCount: 10, expectedBoundaryCount: 9, markedWords: 0, message: '请回听并标记字界。' },
  }] }))));
  render(<AssistantFeedbackPage />);
  fireEvent.click(await screen.findByText('练习卡 · 一句话嗓音分析'));
  expect(screen.getByText('校准字界')).toBeTruthy();
  expect(screen.getByText('需手动校准')).toBeTruthy();
  for (const [label, value] of [['候选分界数', '10'], ['语料所需分界数', '9'], ['已标记字数', '0']]) {
    expect(screen.getByText(label).nextElementSibling.textContent).toBe(value);
  }
  expect(screen.getByText('请回听并标记字界。')).toBeTruthy();
});

it('uses the signed admin endpoint to publish a private reply to the selected submission', async () => {
  const calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const input = JSON.parse(init.body);
    calls.push(input);
    expect(new URL(url).pathname).toMatch(/\/admin\/assistant-feedback$/);
    expect(init.headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 /);
    const result = input.op === 'list' ? { items: [{ key: 'selected', submittedAt: '2026-12-01', rating: 4, text: '这个字应该怎么读？' }] }
      : { teamReply: { text: input.text, createdAt: '2026-12-02' } };
    return new Response(JSON.stringify(result));
  }));
  render(<AssistantFeedbackPage />);
  await screen.findByText('这个字应该怎么读？');
  fireEvent.click(screen.getByRole('button', { name: '撰写回复' }));
  fireEvent.change(screen.getByLabelText('团队回复'), { target: { value: '感谢说明，边界会再核对。' } });
  fireEvent.click(screen.getByRole('button', { name: '发布给提交者' }));
  await screen.findByText('团队回复：感谢说明，边界会再核对。');
  expect(calls).toEqual([{ op: 'list', cursor: null }, { op: 'reply', key: 'selected', text: '感谢说明，边界会再核对。' }]);
});
