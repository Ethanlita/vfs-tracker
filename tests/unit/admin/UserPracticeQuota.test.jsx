import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import UserPracticeQuota from '../../../src/admin/components/UserPracticeQuota.jsx';
import { saveUserDailyPoints, USER_DAILY_POINTS_FIELD } from '../../../src/admin/services/userPracticeQuota.js';
import { buildProfileUpdate } from '../../../lambda-functions/updateUserProfile/profile-update.mjs';

const field = USER_DAILY_POINTS_FIELD;
const mockClient = () => ({ send: vi.fn().mockResolvedValue({}) });

describe('单账户练习点数覆盖', () => {
  it('仅在目标用户及原值匹配时更新指定顶层字段；0 与继承不同', async () => {
    const client = mockClient();
    expect(await saveUserDailyPoints(client, 'A', 0, undefined)).toEqual({ userId: 'A', [field]: 0 });
    expect(await saveUserDailyPoints(client, 'A', null, 0)).toEqual({ userId: 'A', [field]: null });
    const [set, remove] = client.send.mock.calls.map(([command]) => command.input);
    expect(set.Key).toEqual({ userId: 'A' });
    expect(set.ExpressionAttributeNames).toEqual({ '#userId': 'userId', '#points': field });
    expect(set.UpdateExpression).toBe('SET #points = :points');
    expect(set.ExpressionAttributeValues).toEqual({ ':points': 0, ':previous': null });
    expect(set.ConditionExpression).toBe('attribute_exists(#userId) AND (attribute_not_exists(#points) OR #points = :previous)');
    expect(remove.UpdateExpression).toBe('REMOVE #points');
    expect(remove.ConditionExpression).toBe('attribute_exists(#userId) AND #points = :previous');
    expect(remove.ExpressionAttributeValues).toEqual({ ':previous': 0 });
  });

  it('校验范围和身份；自助资料更新不能写入覆盖字段', async () => {
    const client = mockClient();
    for (const bad of [-1, 1001, 1.5, '24', false, undefined]) {
      await expect(saveUserDailyPoints(client, 'A', bad, null)).rejects.toThrow();
    }
    await expect(saveUserDailyPoints(client, ' ', 1, null)).rejects.toThrow();
    expect(client.send).not.toHaveBeenCalled();
    await saveUserDailyPoints(client, 'A', 1000, 1);
    expect(client.send).toHaveBeenCalledOnce();
    expect(() => buildProfileUpdate({ [field]: 1000 }, 'now')).toThrow();
  });

  it('分别显示继承、零额度和恢复后的状态；失败保留草稿', async () => {
    const client = mockClient();
    function Drawer() {
      const [user, setUser] = useState({ userId: 'A' });
      return <UserPracticeQuota client={client} user={user} onSaved={patch => setUser(old => ({ ...old, ...patch }))} />;
    }
    render(<Drawer />);
    expect(screen.getByText('Pre-Release')).toBeVisible();
    expect(screen.getByText('当前继承全局额度')).toBeInTheDocument();
    const input = screen.getByRole('spinbutton', { name: '账户额度（点/日）' });
    fireEvent.change(input, { target: { value: '0' } });
    client.send.mockRejectedValueOnce(Object.assign(new Error(), { name: 'ConditionalCheckFailedException' }));
    const save = screen.getByRole('button', { name: '保存账户额度' });
    fireEvent.click(save);
    expect(await screen.findByRole('alert')).toHaveTextContent('刷新用户列表');
    expect(input).toHaveValue(0);
    fireEvent.click(save);
    expect(await screen.findByText('当前账户额度为 0 点/日')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '恢复全局额度' }));
    await waitFor(() => expect(input).toHaveValue(null));
    expect(screen.getByText('当前继承全局额度')).toBeInTheDocument();
  });
});
