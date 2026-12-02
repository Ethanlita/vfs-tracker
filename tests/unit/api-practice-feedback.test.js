import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ post: vi.fn(), session: vi.fn() }));
vi.mock('aws-amplify/api', () => ({ post: mocks.post, get: vi.fn(), put: vi.fn(), del: vi.fn() }));
vi.mock('aws-amplify/auth', () => ({ fetchAuthSession: mocks.session }));
import { requestPracticeCoach } from '../../src/api.js';

const payload = { mode: 'practice_feedback', provider: 'gemini', modelId: 'gemini-4-hydrogen',
  expectedPoints: 4, requestId: 'f1b004ac-5be1-46a1-8f10-e0a41edf1a8e', source: 'measured', goal: 'clarity',
  target: 'di4', effort: 'easy', preference: 'B', audioConsent: false, metrics: { levelDeltaDb: -3, pitchDeltaSt: null } };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.session.mockResolvedValue({ tokens: { idToken: { payload: { sub: 'owner' }, toString: () => 'test-token' } } });
});

it('rejects unsupported requests or changed account before the signed POST', async () => {
  await expect(requestPracticeCoach({ ...payload, clips: { A: 'private-audio', B: 'private-audio' } }, 'owner')).rejects.toThrow();
  await expect(requestPracticeCoach({ ...payload, effort: 'pain' }, 'owner')).rejects.toThrow();
  await expect(requestPracticeCoach(payload, 'someone-else')).rejects.toThrow();
  expect(mocks.post).not.toHaveBeenCalled();
});

it('throws only the safe error code and quota on a rejected feedback POST', async () => {
  const quota = { used: 4, remaining: 20, limit: 24, nextResetAt: null };
  const upstream = Object.assign(new Error('sensitive-provider-diagnostic'), {
    response: { statusCode: 429, body: JSON.stringify({ error: 'coach_quota_reached', quota, private: 'private-error-detail' }) },
  });
  mocks.post.mockReturnValue({ response: Promise.reject(upstream) });
  const error = await requestPracticeCoach({ ...payload, notes: 'private-request' }, 'owner').catch(value => value);
  expect(error.responseBody).toEqual({ error: 'coach_quota_reached', quota });
  expect(error.originalError).toBeUndefined();
  expect(error.details).toBeUndefined();
  expect(JSON.stringify(error)).not.toMatch(/private-|sensitive-provider/);
  expect(mocks.post).toHaveBeenCalledTimes(1);
  expect(mocks.post.mock.calls[0][0].options.body).toEqual(payload);
});
