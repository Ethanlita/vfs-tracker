import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import VoiceModelControls from '../../../src/components/VoiceModelControls.jsx';
import { getPracticeModelCatalog } from '../../../lambda-functions/gemini-proxy/practiceModels.mjs';
import { practiceCoachCatalog } from '../../../src/utils/practiceCoachBridge.js';

const quota = { limit: 24, remaining: 18, used: 6, nextResetAt: '2027-01-10T12:20:00.000Z' };
function controls(balance = quota) {
  const server = getPracticeModelCatalog({ openai: true, gemini: true, anthropic: false });
  const catalog = practiceCoachCatalog({ success: true, ...server, quota: balance });
  const onModel = vi.fn();
  render(<VoiceModelControls catalog={catalog} model="gpt-6-luna" onModel={onModel} />);
  return onModel;
}

describe('voice model controls', () => {
  it('lists every allowed model by label including the two versioned GPT models', () => {
    const change = controls();
    const select = screen.getByRole('combobox', { name: '模型' });
    expect(within(select).getAllByRole('option').map(option => option.value)).toEqual([
      'claude-haiku', 'claude-opus', 'claude-sonnet', 'gemini-4-hydrogen', 'gemini-4-neon',
      'gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol',
    ]);
    expect(select.querySelector('[value="claude-haiku"]')).toBeDisabled();
    fireEvent.change(select, { target: { value: 'gpt-6.2-sol' } });
    expect(change).toHaveBeenCalledWith('gpt-6.2-sol');
  });

  it('shows exact usage and local recovery time on hover, focus and click', () => {
    controls();
    const button = screen.getByRole('button', { name: /额度详情/ });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    fireEvent.pointerEnter(button);
    expect(screen.getByRole('tooltip')).toHaveTextContent('已用 6 点 · 剩余 18 / 24 点');
    expect(screen.getByRole('tooltip').querySelector('time')).toHaveAttribute('datetime', quota.nextResetAt);
    fireEvent.pointerLeave(button);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    fireEvent.focus(button);
    expect(screen.getByRole('tooltip')).toBeVisible();
    fireEvent.keyDown(button, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    fireEvent.click(button);
    expect(screen.getByRole('tooltip')).toBeVisible();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('keeps a paused account with outstanding usage and no reported reset honest', () => {
    controls({ limit: 0, remaining: 0, used: 3, nextResetAt: null });
    fireEvent.click(screen.getByRole('button', { name: /额度详情/ }));
    expect(screen.getByRole('tooltip')).toHaveTextContent('已用 3 点 · 剩余 0 / 0 点');
    expect(screen.getByRole('tooltip')).toHaveTextContent('下次恢复时间暂不可用');
  });
});
