import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import VoiceModelControls from '../../../src/components/VoiceModelControls.jsx';
import { getPracticeModelCatalog } from '../../../lambda-functions/gemini-proxy/practiceModels.mjs';
import { practiceCoachCatalog } from '../../../src/utils/practiceCoachBridge.js';

const quota = { limit: 24, remaining: 18, used: 6, nextResetAt: '2027-01-10T12:20:00.000Z' };
function controls(balance = quota, model = 'gpt-6-luna') {
  const server = getPracticeModelCatalog({ openai: true, gemini: true, anthropic: false });
  const catalog = practiceCoachCatalog({ success: true, ...server, quota: balance });
  const onModel = vi.fn();
  render(<VoiceModelControls catalog={catalog} model={model} onModel={onModel} />);
  return onModel;
}

describe('voice model controls', () => {
  it('shows only the current short name in the group and full pricing and availability on expansion', async () => {
    const change = controls(quota, 'gemini-4-hydrogen');
    const group = screen.getByRole('group', {name:'模型与额度'});
    const trigger = within(group).getByRole('button', {name:'模型'});
    expect(trigger).toHaveTextContent(/^Hydrogen$/);
    expect(trigger).toHaveAccessibleDescription('Gemini 4 Hydrogen · 4 点');
    expect(within(group).getByRole('button', {name:/额度详情/})).toBeVisible();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    fireEvent.keyDown(trigger, {key:'ArrowDown'});
    const menu = await screen.findByRole('menu', {name:'选择模型'});
    const items = within(menu).getAllByRole('menuitemradio');
    expect(items.map(item => item.querySelector('.vc-model-name').firstChild.textContent)).toEqual([
      'Claude Haiku 5.5', 'Claude Opus 5.5', 'Claude Sonnet 5.5', 'Gemini 4 Hydrogen', 'Gemini 4 Neon',
      'GPT-6 Luna', 'GPT-6.1 Terra', 'GPT-6.2 Sol',
    ]);
    expect(within(menu).getByRole('menuitemradio', {name:/Gemini 4 Hydrogen.*4 点/})).toHaveAttribute('aria-checked','true');
    expect(items[0]).toHaveAttribute('aria-disabled','true');
    expect(items[0]).toHaveTextContent('服务端未配置密钥');
    fireEvent.click(items[0]);
    expect(change).not.toHaveBeenCalled();
    fireEvent.click(within(menu).getByRole('menuitemradio', {name:/GPT-6.2 Sol/}));
    expect(change).toHaveBeenCalledWith('gpt-6.2-sol');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('restores keyboard focus on Escape without changing the model', async () => {
    const change = controls();
    const trigger = screen.getByRole('button', {name:'模型'});
    trigger.focus();
    fireEvent.keyDown(trigger, {key:'Enter'});
    const menu = await screen.findByRole('menu', {name:'选择模型'});
    fireEvent.keyDown(menu, {key:'Escape'});
    await waitFor(()=>expect(trigger).toHaveFocus());
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(change).not.toHaveBeenCalled();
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
