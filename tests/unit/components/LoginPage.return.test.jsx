/** @file 登录表单、认证交接和返回原页面的路由回归。 */
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import LoginPage from '../../../src/components/LoginPage';
import RouteAccessGuard from '../../../src/routes/RouteAccessGuard.jsx';

const mocks = vi.hoisted(() => ({ auth: {}, success: vi.fn() }));
vi.mock('../../../src/contexts/AuthContext', () => ({ useAuth: () => mocks.auth }));
vi.mock('../../../src/hooks/useDocumentMeta', () => ({ useDocumentMeta: () => {} }));
vi.mock('aws-amplify', () => ({ Amplify: { getConfig: () => ({ Auth: { Cognito: { userPoolId: 'test' } } }) } }));
vi.mock('@aws-amplify/ui-react', () => ({
  Authenticator: ({ children }) => children({ user: { userId: 'user-a' } }),
  translations: {},
}));
vi.mock('../../../src/components/CustomAuthenticator', () => ({
  default: ({ children }) => <button onClick={() => children({ user: { userId: 'user-a' } })}>提交登录</button>,
}));

const target = '/voice-assistant?from=login-test#practice';
const entry = '/login?returnUrl=' + encodeURIComponent(target);

/** 使用应用的路由守卫，保留等待期间卸载和重新挂载登录页的生命周期。 */
function LoginRoutes({ initialEntry = entry }) {
  return <MemoryRouter initialEntries={[initialEntry]}>
    <Routes>
      <Route element={<RouteAccessGuard allowIncompleteProfile />}>
        <Route path="/login" element={<LoginPage />} />
      </Route>
      <Route path="*" element={<Destination />} />
    </Routes>
  </MemoryRouter>;
}

/** 展示最终导航地址，覆盖路径、查询和片段。 */
function Destination() {
  const { pathname, search, hash } = useLocation();
  return <output aria-label="返回地址">{pathname + search + hash}</output>;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth = {
    user: null, isAuthenticated: false, authStatus: 'unauthenticated', authInitialized: true,
    profileLoading: false, needsProfileSetup: false, handleAuthSuccess: mocks.success,
  };
});

it.each([
  { form: '新版', needsSetup: false },
  { form: '旧版', needsSetup: true },
])('$form 登录成功后在资料就绪前保留等待界面，再跳转一次', async ({ form, needsSetup }) => {
  const view = render(<LoginRoutes />);
  if (form === '旧版') {
    fireEvent.click(await screen.findByRole('button', { name: '切换到旧版登录页' }));
  } else {
    fireEvent.click(await screen.findByRole('button', { name: '提交登录' }));
  }
  expect(mocks.success).toHaveBeenCalledTimes(1);

  mocks.auth.authStatus = 'authenticated';
  view.rerender(<LoginRoutes />);
  expect(screen.getByRole('status')).toHaveTextContent('正在验证身份认证状态');
  Object.assign(mocks.auth, { user: { userId: 'user-a' }, isAuthenticated: true, profileLoading: true });
  view.rerender(<LoginRoutes />);
  expect(screen.queryByRole('button', { name: '提交登录' })).not.toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('正在读取用户资料');
  expect(screen.queryByLabelText('返回地址')).not.toBeInTheDocument();

  Object.assign(mocks.auth, { profileLoading: false, needsProfileSetup: needsSetup });
  view.rerender(<LoginRoutes />);
  const expected = needsSetup ? '/profile-setup-wizard?returnUrl=' + encodeURIComponent(target) : target;
  expect(await screen.findByLabelText('返回地址')).toHaveTextContent(expected);
  expect(mocks.success).toHaveBeenCalledTimes(1);
});

it('已登录用户直接打开登录链接，资料不完整时也可返回本地计算工具', async () => {
  Object.assign(mocks.auth, { user: { userId: 'user-a' }, authStatus: 'authenticated', isAuthenticated: true, needsProfileSetup: true });
  render(<LoginRoutes initialEntry="/login?returnUrl=%2Fquick-f0-test" />);
  expect(await screen.findByLabelText('返回地址')).toHaveTextContent('/quick-f0-test');
  expect(mocks.success).not.toHaveBeenCalled();
});

it('等待资料期间登出后恢复登录表单', async () => {
  const signedOut = mocks.auth;
  mocks.auth = { ...signedOut, user: { userId: 'user-a' }, authStatus: 'authenticated', isAuthenticated: true, profileLoading: true };
  const view = render(<LoginRoutes />);
  expect(screen.getByRole('status')).toHaveTextContent('正在读取用户资料');
  mocks.auth = signedOut;
  view.rerender(<LoginRoutes />);
  expect(await screen.findByRole('button', { name: '提交登录' })).toBeVisible();
  expect(screen.queryByLabelText('返回地址')).not.toBeInTheDocument();
});
