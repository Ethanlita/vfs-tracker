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
