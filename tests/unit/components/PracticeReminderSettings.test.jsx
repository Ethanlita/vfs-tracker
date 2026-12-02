import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PracticeReminderSettings from '../../../src/components/PracticeReminderSettings.jsx';

const empty = {
  revision: 0, enabled: false, localTime: '19:00', timeZone: null, maskedEmail: 'l***@example.com',
  verified: true, available: true, nextSendAt: null,
};
const on = { ...empty, enabled: true, revision: 1, localTime: '07:15', timeZone: 'Asia/Tokyo', nextSendAt: '2026-12-02T22:15:00Z' };

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

afterEach(cleanup);
describe('个人中心每日练习提醒', () => {
  it('新账户明确勾选后，按所选时区提交且只使用账户身份绑定的接口', async () => {
    const request = vi.fn().mockResolvedValueOnce(empty).mockResolvedValueOnce(on);
    render(<PracticeReminderSettings ownerId="account-a" request={request} />);
    expect(await screen.findByText(/l\*\*\*@example.com/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /每日练习提醒.*Pre-Release/ })).toBeVisible();
    expect(request).toHaveBeenCalledWith('/practice-reminders', { action: 'get' }, 'account-a');
    expect(screen.getByRole('button', { name: '保存提醒设置' })).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(screen.getByLabelText('提醒时区')).toHaveValue(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
    fireEvent.change(screen.getByLabelText('提醒时间'), { target: { value: '07:15' } });
    fireEvent.change(screen.getByLabelText('提醒时区'), { target: { value: 'Asia/Tokyo' } });
    fireEvent.click(screen.getByRole('button', { name: '保存提醒设置' }));
    await screen.findByText('每日练习提醒已保存。');
    expect(request).toHaveBeenLastCalledWith('/practice-reminders', {
      action: 'set', enabled: true, expectedRevision: 0, consent: true, localTime: '07:15', timeZone: 'Asia/Tokyo',
    }, 'account-a');
    expect(screen.getByText(/下次预计发送于/)).toHaveTextContent('Asia/Tokyo');
  });

  it('已启用账户可修改时间，随后关闭仅提交当前修订号', async () => {
    const changed = { ...on, revision: 2, localTime: '09:00' };
    const request = vi.fn().mockResolvedValueOnce(on).mockResolvedValueOnce(changed)
      .mockResolvedValueOnce({ ...changed, revision: 3, enabled: false, nextSendAt: null });
    render(<PracticeReminderSettings ownerId="a" request={request} />);
    expect(await screen.findByLabelText('提醒时间')).toHaveValue('07:15');
    fireEvent.change(screen.getByLabelText('提醒时间'), { target: { value: '09:00' } });
    fireEvent.click(screen.getByRole('button', { name: '保存提醒设置' }));
    await screen.findByText('每日练习提醒已保存。');
    expect(request).toHaveBeenLastCalledWith('/practice-reminders', {
      action: 'set', enabled: true, expectedRevision: 1, localTime: '09:00', timeZone: 'Asia/Tokyo',
    }, 'a');
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: '保存提醒设置' }));
    await screen.findByText('每日练习提醒已关闭。');
    expect(request).toHaveBeenLastCalledWith('/practice-reminders', { action: 'set', enabled: false, expectedRevision: 2 }, 'a');
  });

  it('拒绝无效时区，遇到版本冲突时须读回最新设置', async () => {
    const request = vi.fn().mockResolvedValueOnce(on)
      .mockRejectedValueOnce(Object.assign(new Error('conflict'), { statusCode: 409 }))
      .mockResolvedValueOnce({ ...on, revision: 9, localTime: '21:30' });
    render(<PracticeReminderSettings ownerId="a" request={request} />);
    const tz = await screen.findByLabelText('提醒时区');
    fireEvent.change(tz, { target: { value: 'Invalid/Zone' } });
    fireEvent.click(screen.getByRole('button', { name: '保存提醒设置' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('有效的时间和时区');
    expect(request).toHaveBeenCalledTimes(1);
    fireEvent.change(tz, { target: { value: 'Europe/London' } });
    fireEvent.click(screen.getByRole('button', { name: '保存提醒设置' }));
    await screen.findByText(/已在其他地方更新/);
    expect(screen.getByRole('button', { name: '保存提醒设置' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '重新读取提醒设置' }));
    await waitFor(() => expect(screen.getByLabelText('提醒时间')).toHaveValue('21:30'));
  });

  it('只允许已验证邮箱且服务可用时新开通，已启用用户仍能关闭', async () => {
    const request = vi.fn().mockResolvedValueOnce({ ...empty, available: false, verified: false, maskedEmail: null })
      .mockResolvedValueOnce({ ...on, available: false, verified: false, maskedEmail: null })
      .mockResolvedValueOnce({ ...empty, available: false, verified: false, maskedEmail: null, revision: 2 });
    const view = render(<PracticeReminderSettings ownerId="a" request={request} />);
    expect(await screen.findByText('邮件提醒服务尚未启用。')).toBeInTheDocument();
    expect(screen.getByText(/请先验证账户邮箱/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox')).toBeDisabled();
    view.rerender(<PracticeReminderSettings ownerId="b" request={request} />);
    await waitFor(() => expect(screen.getByRole('checkbox')).toBeChecked());
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: '保存提醒设置' }));
    expect(await screen.findByText('每日练习提醒已关闭。')).toBeInTheDocument();
    expect(request).toHaveBeenLastCalledWith('/practice-reminders', { action: 'set', expectedRevision: 1, enabled: false }, 'b');
  });

  it('切换账号以后迟到的加载响应不会显示原账号设置', async () => {
    const late = deferred();
    const request = vi.fn().mockReturnValueOnce(late.promise).mockResolvedValueOnce({ ...empty, maskedEmail: 'b***@mail.test' });
    const view = render(<PracticeReminderSettings ownerId="a" request={request} />);
    view.rerender(<PracticeReminderSettings ownerId="b" request={request} />);
    await screen.findByText(/b\*\*\*@mail.test/);
    late.resolve(on);
    await late.promise;
    expect(screen.getByText(/b\*\*\*@mail.test/)).toBeInTheDocument();
    expect(screen.queryByText(/l\*\*\*@example.com/)).not.toBeInTheDocument();
  });

  it('服务端发现邮箱验证已失效时，读回状态后才能重新开启', async () => {
    const request = vi.fn().mockResolvedValueOnce(empty)
      .mockRejectedValueOnce(Object.assign(new Error('not verified'), { statusCode: 409, responseBody: { error: 'verified_email_required' } }))
      .mockResolvedValueOnce({ ...empty, verified: false, maskedEmail: null });
    render(<PracticeReminderSettings ownerId="a" request={request} />);
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: '保存提醒设置' }));
    await screen.findByText(/邮箱验证状态已变化/);
    expect(screen.getByRole('button', { name: '保存提醒设置' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '重新读取提醒设置' }));
    await screen.findByText(/请先验证账户邮箱/);
    expect(screen.getByRole('checkbox')).toBeDisabled();
  });
});
