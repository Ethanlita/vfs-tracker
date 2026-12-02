import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { TABLES } from './dynamodb';

export const USER_DAILY_POINTS_FIELD = 'practiceCoachDailyPoints';
export const MAX_USER_DAILY_POINTS = 1000;

/** null removes the override. The comparison prevents stale drawers from overwriting another administrator. */
export async function saveUserDailyPoints(client, userId, next, previous) {
  if (typeof userId !== 'string' || !userId.trim()) throw new TypeError('缺少账号 ID');
  if (next !== null && (!Number.isInteger(next) || next < 0 || next > MAX_USER_DAILY_POINTS)) {
    throw new RangeError('账户额度必须是 0 到 1000 的整数');
  }
  const isInherited = previous == null;
  const values = { ':previous': previous ?? null };
  if (next !== null) values[':points'] = next;
  await client.send(new UpdateCommand({
    TableName: TABLES.USERS,
    Key: { userId },
    UpdateExpression: next === null ? 'REMOVE #points' : 'SET #points = :points',
    ConditionExpression: 'attribute_exists(#userId) AND ' +
      (isInherited ? '(attribute_not_exists(#points) OR #points = :previous)' : '#points = :previous'),
    ExpressionAttributeNames: { '#userId': 'userId', '#points': USER_DAILY_POINTS_FIELD },
    ExpressionAttributeValues: values,
  }));
  return { userId, [USER_DAILY_POINTS_FIELD]: next };
}
