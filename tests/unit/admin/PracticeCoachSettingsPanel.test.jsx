import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import RateLimitConfigPage from '../../../src/admin/components/RateLimitConfigPage.jsx';
import { PRACTICE_SETTINGS_PARAMETER } from '../../../lambda-functions/gemini-proxy/practiceCoachSettings.mjs';

const { client, getLegacy } = vi.hoisted(() => ({ client: { send: vi.fn() }, getLegacy: vi.fn() }));
vi.mock('../../../src/admin/contexts/AWSClientContext', () => ({
  useAWSClients: () => ({ clients: { ssm: client } }),
}));
vi.mock('../../../src/admin/services/ssm', async load => ({
  ...await load(), getRateLimitConfig: getLegacy,
}));
const legacy = { adviceWindowHours: 24, adviceMaxRequests: 10, songWindowHours: 24, songMaxRequests: 10 };
const missing = { Parameters: [], InvalidParameters: [PRACTICE_SETTINGS_PARAMETER] };

describe('practice coach administrator panel', () => {
  beforeEach(() => { client.send.mockReset(); getLegacy.mockReset(); });

  it('edits models and the default allowance even if the separate legacy panel fails', async () => {
    let stored;
    getLegacy.mockRejectedValue(new Error('旧配置暂不可用'));
    client.send.mockImplementation(async ({ input }) => {
      if (input.Value) { stored = JSON.parse(input.Value); return { Version: 1 }; }
      return stored ? { Parameters: [{ Name: PRACTICE_SETTINGS_PARAMETER, Type: 'String', Value: JSON.stringify(stored) }] } : missing;
    });
    const view = render(<RateLimitConfigPage />);
    const panel = within(screen.getByRole('region', { name: '练习教练额度' }));
    expect(panel.getByText('Pre-Release')).toBeVisible();
    const amount = await panel.findByRole('spinbutton', { name: /每个账户默认点数/ });
    expect(amount).toHaveValue(24);
    expect(await screen.findByText('旧配置暂不可用')).toBeInTheDocument();
    fireEvent.change(amount, { target: { value: '0' } });
    fireEvent.change(panel.getByRole('spinbutton', { name: /Claude Haiku.*每次点数/ }), { target: { value: '3' } });
    await userEvent.click(panel.getByRole('checkbox', { name: /启用 Claude Opus/ }));
    await userEvent.click(panel.getByRole('button', { name: '保存练习额度' }));
    expect(await panel.findByText('已保存并核对练习额度。')).toBeInTheDocument();
    expect(stored).toEqual({ dailyPoints: 0, modelMultipliers: { 'claude-haiku': 3 }, disabledModels: ['claude-opus'] });
    view.unmount();
    render(<RateLimitConfigPage />);
    await waitFor(() => expect(screen.getByRole('spinbutton', { name: /每个账户默认点数/ })).toHaveValue(0));
    expect(screen.getByRole('checkbox', { name: /启用 Claude Opus/ })).not.toBeChecked();
  });

  it('isolates permission failures, retries reads, and prevents out-of-range writes', async () => {
    getLegacy.mockResolvedValue(legacy);
    client.send.mockRejectedValueOnce(new Error('AccessDenied')).mockResolvedValue(missing);
    render(<RateLimitConfigPage />);
    const panel = within(screen.getByRole('region', { name: '练习教练额度' }));
    expect(await panel.findByText(/读取失败/)).toBeInTheDocument();
    expect(panel.queryByRole('spinbutton')).toBeNull();
    expect(await screen.findByText('AI 建议分析')).toBeInTheDocument();
    await userEvent.click(panel.getByRole('button', { name: '重新读取练习额度' }));
    const amount = await panel.findByRole('spinbutton', { name: /每个账户默认点数/ });
    fireEvent.change(amount, { target: { value: '1001' } });
    await userEvent.click(panel.getByRole('button', { name: '保存练习额度' }));
    expect(await panel.findByText('默认额度必须是 0 到 1000 之间的整数。')).toBeInTheDocument();
    expect(client.send.mock.calls.every(([command]) => !Object.hasOwn(command.input, 'Value'))).toBe(true);
  });
});
