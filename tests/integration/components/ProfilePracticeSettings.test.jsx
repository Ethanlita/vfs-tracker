import { Suspense } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runAssistantStore } from '../../../lambda-functions/gemini-proxy/assistantStore.mjs';
import { useAuth } from '../../../src/contexts/AuthContext.jsx';
import { assistantRequest } from '../../../src/utils/voiceAssistantClient.js';
import MyPage from '../../../src/components/MyPage.jsx';

vi.mock('../../../src/contexts/AuthContext.jsx', () => ({ useAuth: vi.fn() }));
vi.mock('../../../src/utils/voiceAssistantClient.js', () => ({ assistantRequest: vi.fn() }));
vi.mock('../../../src/api.js', () => ({ getEventsByUserId: vi.fn(async () => []) }));
vi.mock('../../../src/components/InteractiveTimeline', () => ({ default: () => null }));
vi.mock('../../../src/components/VoiceFrequencyChart', () => ({ default: () => null }));
vi.mock('../../../src/components/PendingSyncButton.jsx', () => ({ default: () => null }));
vi.mock('../../../src/components/PracticeReminderSettings.jsx', () => ({
  default: ({ ownerId }) => <p>提醒账户 {ownerId}</p>,
}));

const plan = { id: 'plan-1', title: '短句练习', days: [1, 3], items: [
  { id: 'one', exerciseId: 'resonance', title: '轻哼与元音共鸣' },
] };
const session = { id: 'session-1', date: '2026-12-01', planId: plan.id,
  items: plan.items, completedItemIds: [], activeItemId: 'one' };
let store;
const call = (op, input, owner = 'alice') => runAssistantStore(owner, op, input, { store });
function signedIn(owner) {
  vi.mocked(useAuth).mockReturnValue({ user: owner ? { userId: owner, username: owner } : null });
}
function page(path = '/mypage?tab=practice') {
  return <MemoryRouter initialEntries={[path]}><Suspense fallback={<p>载入页面</p>}><MyPage /></Suspense></MemoryRouter>;
}
beforeEach(() => {
  signedIn('alice');
  const rows = new Map();
  store = {
    async readState(owner) { return structuredClone(rows.get(owner) || { revision: 0, plans: [], session: null }); },
    async saveState(owner, revision, next) {
      if ((rows.get(owner)?.revision || 0) !== revision) return false;
      rows.set(owner, structuredClone(next));
      return true;
    },
  };
  vi.mocked(assistantRequest).mockReset().mockImplementation(call);
});

describe('个人中心里的助手计划', () => {
  it('从仪表板管理助手创建的同一份计划，编辑和删除均保留进行中的练习', async () => {
    await call('plan.create', { expectedRevision: 0, plan });
    await call('session.save', { expectedRevision: 1, session });
    render(page('/mypage'));
    expect(assistantRequest).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('link', { name: /练习计划与提醒.*Pre-Release/ }));
    expect(await screen.findByRole('heading', { level: 1, name: /练习计划与提醒.*Pre-Release/ })).toBeVisible();
    expect(screen.getByRole('link', { name: /进入练声助手.*Pre-Release/ })).toHaveAttribute('href', '/voice-assistant');
    expect(await screen.findByText('短句练习')).toBeVisible();
    expect(screen.getByRole('heading', { name: /练习计划\s*Pre-Release/ })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /编辑.*短句练习/ }));
    fireEvent.change(screen.getByLabelText('计划名称'), { target: { value: '轻松朗读' } });
    fireEvent.click(screen.getByRole('button', { name: '保存计划' }));
    expect(await screen.findByText('轻松朗读')).toBeVisible();
    expect(await call('state.get', {})).toMatchObject({ revision: 3, plans: [{ id: plan.id, title: '轻松朗读' }], session });
    fireEvent.click(screen.getByRole('button', { name: /删除.*轻松朗读/ }));
    expect((await call('state.get', {})).plans).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await screen.findByText('还没有练习计划。');
    expect(await call('state.get', {})).toMatchObject({ revision: 4, plans: [], session });
    expect(assistantRequest.mock.calls.every(args => args[2] === 'alice')).toBe(true);
  });

  it('另一页面改过计划时关闭旧草稿并展示新的内容', async () => {
    await call('plan.create', { expectedRevision: 0, plan });
    render(page());
    fireEvent.click(await screen.findByRole('button', { name: /编辑.*短句练习/ }));
    fireEvent.change(screen.getByLabelText('计划名称'), { target: { value: '旧的草稿' } });
    await call('plan.update', { expectedRevision: 1, plan: { ...plan, title: '助手的新安排' } });
    fireEvent.click(screen.getByRole('button', { name: '保存计划' }));
    expect(await screen.findByText('助手的新安排')).toBeVisible();
    expect(screen.queryByLabelText('计划名称')).toBeNull();
    expect((await call('state.get', {})).revision).toBe(2);
  });

  it('读失败时可以重试，不把失败显示成没有计划', async () => {
    vi.mocked(assistantRequest).mockRejectedValueOnce(new Error('network'));
    render(page());
    expect(await screen.findByRole('alert')).toHaveTextContent('未能读取');
    expect(screen.queryByText('还没有练习计划。')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重新读取计划' }));
    expect(await screen.findByText('还没有练习计划。')).toBeVisible();
    expect(assistantRequest).toHaveBeenCalledTimes(2);
  });

  it('切换账号后忽略旧读取，登出后不再读取计划或提醒', async () => {
    let release;
    vi.mocked(assistantRequest).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const view = render(page());
    await waitFor(() => expect(assistantRequest).toHaveBeenCalledWith('state.get', {}, 'alice'));
    signedIn('bob');
    view.rerender(page());
    expect(await screen.findByText('还没有练习计划。')).toBeVisible();
    expect(screen.getByText('提醒账户 bob')).toBeVisible();
    await act(async () => release({ revision: 1, plans: [plan], session: null }));
    expect(screen.queryByText('短句练习')).toBeNull();
    signedIn(null);
    view.rerender(page());
    expect(screen.queryByText(/提醒账户/)).toBeNull();
    expect(screen.getByText('登录后可以管理你的练习计划和提醒。')).toBeVisible();
    expect(assistantRequest.mock.calls.map(args => args[2])).toEqual(['alice', 'bob']);
  });
});
