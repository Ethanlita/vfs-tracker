import React from 'react';
import { webcrypto } from 'node:crypto';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import VoiceAssistantPlans from '../../../src/components/VoiceAssistantPlans.jsx';

const day = '2026-12-01';
const exercises = [{ id: 'resonance', title: '轻哼转元音' }, { id: 'scale', title: '音阶' }];
const items = exercises.map((exercise, i) => ({ id: 'item-' + i, exerciseId: exercise.id, title: exercise.title }));
const plan = { id: 'plan-1', title: '我的计划', days: [2], items };
const original = { revision: 4, plans: [plan], session: null };
const snapshot = { id: 'session-1', planId: plan.id, date: day, items, completedItemIds: [], activeItemId: items[0].id };

function mount(state, request) {
  const onStateChange = vi.fn(), onStart = vi.fn(), onError = vi.fn();
  render(<VoiceAssistantPlans state={state} day={day} request={request} exercises={exercises}
    onStateChange={onStateChange} onStart={onStart} onError={onError} />);
  return { onStateChange, onStart, onError };
}

beforeEach(() => vi.stubGlobal('crypto', webcrypto));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('练习计划', () => {
  it('读取既有练习事件，跳过已记入时间轴但进度缓存尚未更新的练习', async () => {
    const existing = { ...original, session: snapshot };
    const request = vi.fn(async (op, payload) => {
      if (op === 'events.query') return { events: [
        { link: { sessionId: snapshot.id, itemId: items[0].id } },
        { link: { sessionId: 'another-session', itemId: items[1].id } },
      ] };
      return { ...existing, revision: 5, session: payload.session };
    });
    const { onStart } = mount(existing, request);
    fireEvent.click(screen.getByRole('button', { name: '继续今天的练习' }));
    await waitFor(() => expect(onStart).toHaveBeenCalledWith({
      session: { ...snapshot, activeItemId: items[1].id, completedItemIds: [items[0].id] },
      item: items[1],
    }));
    expect(request).toHaveBeenCalledWith('session.save', expect.objectContaining({ expectedRevision: 4 }));
  });

  it('今天已经完成的计划不会为同一项创建重复练习', async () => {
    const previous = { ...snapshot, completedItemIds: items.map(row => row.id) };
    const request = vi.fn().mockResolvedValue({ events: [] });
    const { onStart } = mount({ ...original, session: previous }, request);
    fireEvent.click(screen.getByRole('button', { name: '开始或继续「我的计划」' }));
    await screen.findByText('今天这组练习已全部完成。');
    expect(onStart).not.toHaveBeenCalled();
    expect(request.mock.calls.map(([op]) => op)).toEqual(['events.query']);
  });

  it('删除等待用户确认；版本冲突后刷新计划且不重复提交删除', async () => {
    const request = vi.fn().mockRejectedValueOnce(Object.assign(new Error('revision_conflict'), { status: 409 }))
      .mockResolvedValueOnce({ ...original, revision: 5 });
    const { onStateChange, onStart } = mount(original, request);
    fireEvent.click(screen.getByRole('button', { name: /删除.*我的计划/ }));
    expect(request).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(onStateChange).toHaveBeenCalledWith({ ...original, revision: 5 }));
    expect(request.mock.calls.map(([op]) => op)).toEqual(['plan.delete', 'state.get']);
    expect(onStart).not.toHaveBeenCalled();
  });

  it('新计划保留用户编排的顺序，每个练习实例都有单独 ID', async () => {
    const request = vi.fn().mockResolvedValue(original);
    mount(original, request);
    fireEvent.click(screen.getByRole('button', { name: '新建计划' }));
    fireEvent.change(screen.getByLabelText('计划名称'), { target: { value: ' 早间练习 ' } });
    fireEvent.click(screen.getByRole('button', { name: '添加练习项目' }));
    fireEvent.change(screen.getByLabelText('第 2 项'), { target: { value: 'scale' } });
    fireEvent.click(screen.getByRole('button', { name: '上移第 2 项' }));
    fireEvent.click(screen.getByRole('button', { name: '保存计划' }));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    const [op, { plan: submitted, expectedRevision }] = request.mock.calls[0];
    expect(op).toBe('plan.create');
    expect(expectedRevision).toBe(4);
    expect(submitted.title).toBe('早间练习');
    expect(submitted.items.map(row => row.exerciseId)).toEqual(['scale', 'resonance']);
    expect(new Set(submitted.items.map(row => row.id)).size).toBe(2);
  });
});
