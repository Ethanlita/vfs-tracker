import { describe, expect, it, vi } from 'vitest';
import { TABLES, getUser, getEvent, queryByUserId, scanTable, updateEventStatus, deleteEvent } from '../../../src/admin/services/dynamodb';

describe('普通管理后台的练声助手私有资料', () => {
  it('管理资料和明细 JSON 不返回私有练习计划与录音引用', async () => {
    const account = { userId: 'u', email:'a@example.test', assistantWorkspace:{ plan:'机密' },assistantRevision:1 };
    const event = { userId:'u',eventId:'e', visibility:'private',details:{notes:'机密'} };
    const client = { send:vi.fn(async command => {
      if (command.input.Key) return { Item:command.input.TableName === TABLES.USERS ? account : event };
      return { Items:[command.input.TableName === TABLES.USERS ? account : event] };
    }) };
    expect((await scanTable(client,TABLES.USERS)).items).toEqual([{ userId:'u',email:'a@example.test' }]);
    expect(await getUser(client,'u')).toEqual({userId:'u',email:'a@example.test'});
    expect((await scanTable(client,TABLES.EVENTS)).items).toEqual([]);
    expect(await queryByUserId(client,TABLES.EVENTS,'u')).toEqual([]);
    expect(await getEvent(client,'u','e')).toBeNull();
  });

  it('审批和删除操作不能触及标记为私有的助手事件', async () => {
    const client = {send:vi.fn(async () => ({Attributes:{}}))};
    await updateEventStatus(client,'u','e','approved');
    await deleteEvent(client,'u','e');
    for (const [command] of client.send.mock.calls) {
      expect(command.input.ConditionExpression).toContain('attribute_not_exists(#visibility) OR #visibility = :public');
      expect(command.input.ExpressionAttributeValues[':public']).toBe('public');
    }
  });
});
