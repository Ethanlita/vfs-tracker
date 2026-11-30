/** @file 两张个人图的默认点序、跨日期的旧记录、组合筛选、独立指标和重置。 */
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { completeSelfTest } from '../../../src/test-utils/fixtures/events/self-test/complete.js';
import { f0HistoryEvents } from '../../../src/test-utils/fixtures/f0-history';
import { ALL_F0_FILTERS, f0MeasurementDimensions, filterF0Events } from '../../../src/utils/f0HistoryFilters';
import { getEventsByUserId } from '../../../src/api';
import Timeline from '../../../src/components/Timeline';
import VoiceFrequencyChart from '../../../src/components/VoiceFrequencyChart';

vi.mock('../../../src/api', () => ({ getEventsByUserId: vi.fn(), getEncouragingMessage: vi.fn() }));
vi.mock('../../../src/contexts/AuthContext.jsx', () => ({ useAuth: () => ({ user: { userId: 'f0-tests' } }) }));
vi.mock('../../../src/components/VFSReminderBanner.jsx', () => ({ default: () => null }));
vi.mock('react-chartjs-2', () => ({ Line: ({ data }) => <output data-testid="points">{JSON.stringify(data.datasets[0].data)}</output> }));
vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }) => <div>{children}</div>,
  AreaChart: ({ data }) => <output data-testid="points">{JSON.stringify(data.map(point => point.value))}</output>,
  Area: () => null, XAxis: () => null, YAxis: () => null, Tooltip: () => null, CartesianGrid: () => null,
}));

const change = (name, value) => fireEvent.change(screen.getByRole('combobox', { name }), { target: { value } });
const points = () => JSON.parse(screen.getByTestId('points').textContent);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 10, 20, 12));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });

it('全部保留原输入；旧日期、备注和应用名称不能推断算法版本', () => {
  expect(filterF0Events(f0HistoryEvents, ALL_F0_FILTERS)).toBe(f0HistoryEvents);
  expect(f0MeasurementDimensions(f0HistoryEvents[1])).toEqual({ task: 'quick', material: 'unknown', algorithmVersion: 'unknown' });
  expect(f0MeasurementDimensions(f0HistoryEvents[3])).toEqual({ task: 'unknown', material: 'unknown', algorithmVersion: 'unknown' });
});

it('旧版在线完整报告只有明确来源且原始自发语均值吻合时才可归类，版本保持未知', () => {
  const f0 = completeSelfTest.details.full_metrics.spontaneous.f0_mean;
  const legacy = { ...completeSelfTest, details: { ...completeSelfTest.details,
    appUsed: 'VFS Tracker Online Analysis', fundamentalFrequency: f0,
  } };
  const unknown = { material: 'unknown', task: 'unknown', algorithmVersion: 'unknown' };
  const expected = { material: 'free-speech', task: 'spontaneous', algorithmVersion: 'unknown' };
  expect(f0MeasurementDimensions(legacy)).toEqual(expected);
  expect(filterF0Events([legacy, ...f0HistoryEvents], expected)).toEqual([legacy]);
  for (const details of [
    { fundamentalFrequency: f0 + 1 },
    { full_metrics: {} },
    { full_metrics: { spontaneous: {} } },
    { fundamentalFrequency: undefined },
    { fundamentalFrequency: 0, full_metrics: { spontaneous: { f0_mean: 0 } } },
    { fundamentalFrequency: String(f0), full_metrics: { spontaneous: { f0_mean: String(f0) } } },
    { appUsed: 'Praat' },
  ]) {
    expect(f0MeasurementDimensions({ ...legacy, details: { ...legacy.details, ...details } })).toEqual(unknown);
  }
  expect(f0MeasurementDimensions({ ...legacy, type: 'hospital_test' })).toEqual(unknown);
  expect(f0MeasurementDimensions({ ...legacy, details: { ...legacy.details, f0Measurement: { task: 'quick' } } }))
    .toEqual({ ...unknown, task: 'quick' });
});

it('个人看板按日期与来源取交集，只影响 F0，并允许清除和筛选未记录版本', () => {
  render(<VoiceFrequencyChart events={f0HistoryEvents} />);
  expect(points()).toEqual([210, 220, 170]);
  change('任务', 'quick');
  expect(points()).toEqual([210]);
  fireEvent.click(screen.getByRole('button', { name: '全部', exact: true }));
  expect(points()).toEqual([180, 210]);
  change('算法版本', 'unknown');
  expect(points()).toEqual([180]);
  change('材料', 'free-speech');
  expect(screen.getByText('当前时间范围内没有符合筛选的基频记录')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Jitter' }));
  expect(points()).toEqual([1.2]);
  expect(screen.queryByRole('combobox', { name: '材料' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '基频 (F0)' }));
  fireEvent.click(screen.getByRole('button', { name: '清除基频筛选' }));
  expect(points()).toEqual([180, 210, 220, 170]);
});

it('首页从全部历史筛选后取最近十条，清除后恢复相同十个点', async () => {
  const extra = Array.from({ length: 10 }, (_, index) => ({
    ...f0HistoryEvents[3], eventId: 'new-' + index, date: '2026-11-18', details: { fundamentalFrequency: 230 + index },
  }));
  getEventsByUserId.mockResolvedValue([...f0HistoryEvents, ...extra]);
  render(<Timeline />);
  await screen.findByTestId('points');
  const recent = Array.from({ length: 10 }, (_, index) => 230 + index);
  expect(points()).toEqual(recent);
  change('任务', 'quick');
  expect(points()).toEqual([180, 210]);
  change('材料', 'free-speech');
  expect(screen.getByText('没有符合当前筛选的基频记录')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '清除基频筛选' }));
  expect(points()).toEqual(recent);
});
