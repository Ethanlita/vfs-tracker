// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { runReminderSettings, runtimeAvailable } from '../../../lambda-functions/practice-reminders/preferences.mjs';
import { handleSettings } from '../../../lambda-functions/practice-reminders/settings.mjs';
import { handleUnsubscribe } from '../../../lambda-functions/practice-reminders/unsubscribe.mjs';

const alice = { sub:'alice-1', 'cognito:username':'alice', email:'alice@example.test', email_verified:'true' };
const bob = { sub:'bob-2', 'cognito:username':'bob', email:'bob@example.test', email_verified:true };
const enable = { action:'set', enabled:true, localTime:'20:30', timeZone:'Asia/Tokyo', expectedRevision:0, consent:true };
const token = c => c.repeat(43);
function fixture() {
  const rows = new Map();
  const store = {
    read: vi.fn(async key => structuredClone(rows.get(key) ?? null)),
    save: vi.fn(async (key, prev, next) => {
      if (rows.get(key)?.revision !== prev?.revision || rows.get(key)?.lastAttemptDay !== prev?.lastAttemptDay) return false;
      rows.set(key, structuredClone(next));
      return true;
    }),
  };
  return { rows, store, available:true, now:() => Date.parse('2026-12-02T05:00:00Z'), token:vi.fn().mockReturnValueOnce(token('a')).mockReturnValue(token('b')) };
}
const ordinary = { httpMethod:'POST', headers:{ 'Content-Type':'application/x-www-form-urlencoded' }, body:'confirm=1',
  queryStringParameters:{ u:'alice-1', t:token('a') } };

describe('private, explicit practice reminder settings', () => {
  it('requires gateway claims, rejects cross-account/recipient payloads, and returns only a verified masked address', async () => {
    const f = fixture(), call = (claims, input) => handleSettings({ httpMethod:'POST', body:JSON.stringify(input),
      requestContext:{ authorizer:{ claims } } }, f);
    expect((await call({}, { action:'get', sub:'alice-1' })).statusCode).toBe(401);
    expect((await call(alice, { ...enable, ownerId:bob.sub })).statusCode).toBe(400);
    expect((await call(alice, { ...enable, email:'mailbox@elsewhere.test' })).statusCode).toBe(400);
    const json = JSON.parse((await call(alice, {action:'get'})).body);
    expect(json).toMatchObject({ enabled:false, available:true, verified:true, revision:0, timeZone:null,
      localTime:'19:00', maskedEmail:'a•••@example.test', nextSendAt:null });
    expect(f.store.save).not.toHaveBeenCalled();
    const created = await runReminderSettings(alice, enable, f);
    expect(created).toMatchObject({ enabled:true, revision:1, nextSendAt:'2026-12-02T11:30:00.000Z' });
    expect(JSON.stringify(created)).not.toContain(token('a'));
    expect(f.rows.get(alice.sub)).not.toHaveProperty('email');
    expect((await runReminderSettings(bob, { action:'get' }, f)).enabled).toBe(false);
    expect(f.rows.get(alice.sub)).toMatchObject({ownerId:alice.sub,cognitoUsername:'alice',dueBucket:'daily',unsubscribeToken:token('a')});
  });

  it('requires explicit consent, active SES settings, a verified claim, and valid local time and IANA zone', async () => {
    const f = fixture();
    expect(runtimeAvailable({PRACTICE_REMINDERS_AVAILABLE:'true', PRACTICE_REMINDERS_FROM:'notify@example.test'})).toBe(true);
    expect(runtimeAvailable({PRACTICE_REMINDERS_AVAILABLE:'false', PRACTICE_REMINDERS_FROM:'notify@example.test'})).toBe(false);
    await expect(runReminderSettings(alice,{ ...enable,consent:false },f)).rejects.toMatchObject({code:'reminder_consent_required'});
    await expect(runReminderSettings({...alice,email_verified:false},enable,f)).rejects.toMatchObject({code:'verified_email_required'});
    await expect(runReminderSettings(alice,enable,{...f,available:false})).rejects.toMatchObject({code:'reminder_unavailable'});
    for (const localTime of ['7:00','24:30','12:60']) {
      await expect(runReminderSettings(alice,{...enable,localTime},f)).rejects.toMatchObject({code:'invalid_reminder_time'});
    }
    await expect(runReminderSettings(alice,{...enable,timeZone:'Not/Real'},f)).rejects.toMatchObject({code:'invalid_reminder_timezone'});
    expect(f.store.save).not.toHaveBeenCalled();
  });

  it('edits by revision, keeps consent on time edits and permits disabling even if sending is unavailable', async () => {
    const f = fixture();
    await runReminderSettings(alice, enable, f);
    await expect(runReminderSettings(alice, { ...enable,localTime:'14:00',expectedRevision:0 },f)).rejects.toMatchObject({code:'reminder_revision_conflict'});
    const edited = await runReminderSettings(alice,{...enable,localTime:'22:10',expectedRevision:1,consent:false},f);
    expect(edited.nextSendAt).toBe('2026-12-02T13:10:00.000Z');
    expect(f.rows.get(alice.sub).unsubscribeToken).toBe(token('a'));
    expect(f.token).toHaveBeenCalledTimes(1);
    const off = await runReminderSettings(alice,{action:'set',enabled:false,expectedRevision:2},{...f,available:false});
    expect(off).toMatchObject({enabled:false,revision:3,available:false,nextSendAt:null});
    for (const key of ['dueBucket','nextAt','unsubscribeToken','deliveryId','consentedAt']) expect(f.rows.get(alice.sub)).not.toHaveProperty(key);
  });

  it('reschedules around a concurrent sending claim and preserves the consumed local day across reactivation', async () => {
    const f = fixture();
    await runReminderSettings(alice,enable,f);
    f.store.save.mockImplementationOnce(async () => {
      Object.assign(f.rows.get(alice.sub),{lastAttemptDay:'2026-12-02',deliveryId:'consumed'});
      return false;
    });
    const edited = await runReminderSettings(alice,{...enable,expectedRevision:1,localTime:'21:15'},f);
    expect(edited.nextSendAt).toBe('2026-12-03T12:15:00.000Z');
    await runReminderSettings(alice,{action:'set',enabled:false,expectedRevision:2},f);
    const fresh = await runReminderSettings(alice,{...enable,expectedRevision:3},f);
    expect(fresh.nextSendAt).toBe('2026-12-03T11:30:00.000Z');
    expect(f.rows.get(alice.sub)).toMatchObject({lastAttemptDay:'2026-12-02',revision:4,unsubscribeToken:token('b')});
  });

  it('uses an owner-keyed consistent read and CAS update without overwriting sender day or storing an address', async () => {
    const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
    let update;
    const send = vi.spyOn(DynamoDBClient.prototype, 'send').mockImplementation(async command => {
      if (command.constructor.name === 'GetItemCommand') {
        expect(command.input).toMatchObject({ TableName:'test-private-reminders', Key:{ownerId:{S:alice.sub}}, ConsistentRead:true });
        return { Item:{ownerId:{S:alice.sub}, revision:{N:'4'}, enabled:{BOOL:true}, time:{S:'19:00'}, timeZone:{S:'Asia/Tokyo'},
          lastAttemptDay:{S:'2026-12-02'}, unsubscribeToken:{S:token('a')}, consentedAt:{N:'1'}} };
      }
      update = command.input;
      return {};
    });
    vi.stubEnv('PRACTICE_REMINDERS_TABLE','test-private-reminders');
    try {
      const result = await runReminderSettings(alice,{...enable,expectedRevision:4},{available:true,now:()=>Date.parse('2026-12-02T05:00:00Z')});
      expect(result).toMatchObject({ revision:5, nextSendAt:'2026-12-03T11:30:00.000Z' });
      expect(update).toMatchObject({ Key:{ownerId:{S:alice.sub}}, ConditionExpression:'#revision = :previousRevision AND #day = :previousDay',
        ExpressionAttributeNames:{'#day':'lastAttemptDay'}, ExpressionAttributeValues:{':previousDay':{S:'2026-12-02'}, ':previousRevision':{N:'4'}} });
      expect(update.UpdateExpression).not.toContain('#day');
      expect(JSON.stringify(update)).not.toContain('alice@example.test');
    } finally {
      send.mockRestore(); vi.unstubAllEnvs();
    }
  });

});

describe('email unsubscribe', () => {
  it('GET and HEAD are safe for mail scanners, and POST must contain an explicit supported confirmation', async () => {
    const f = fixture();
    await runReminderSettings(alice,enable,f);
    f.store.read.mockClear();
    for (const method of ['GET','HEAD']) {
      const r=await handleUnsubscribe({...ordinary,httpMethod:method},f);
      expect(r.statusCode).toBe(200);
      expect(r.headers['Referrer-Policy']).toBe('no-referrer');
      expect(r.body).not.toContain(token('a'));
    }
    expect(f.store.read).not.toHaveBeenCalled();
    expect((await handleUnsubscribe({...ordinary,body:'List-Unsubscribe=maybe'},f)).statusCode).toBe(400);
    expect(f.rows.get(alice.sub).enabled).toBe(true);
    expect((await handleUnsubscribe(ordinary,f)).statusCode).toBe(200);
    expect((await handleUnsubscribe(ordinary,f)).statusCode).toBe(200);
    expect(f.rows.get(alice.sub)).toMatchObject({enabled:false,revision:2});
  });

  it('does not revoke a different account or newly enabled subscription when old mail is forwarded or replayed', async () => {
    const f = fixture();
    await runReminderSettings(alice,enable,f);
    await runReminderSettings(bob,enable,f);
    const other = { ...ordinary, queryStringParameters:{u:bob.sub,t:token('a')} };
    expect((await handleUnsubscribe(other,f)).statusCode).toBe(200);
    expect(f.rows.get(bob.sub).enabled).toBe(true);
    await handleUnsubscribe(ordinary,f);
    await runReminderSettings(alice,{...enable,expectedRevision:2},f);
    await handleUnsubscribe(ordinary,f);
    expect(f.rows.get(alice.sub)).toMatchObject({enabled:true,unsubscribeToken:token('b'),revision:3});
  });

  it.each(['urlencoded','multipart'])('accepts the RFC 8058 %s one-click POST', async kind => {
    const f = fixture();
    await runReminderSettings(alice,enable,f);
    const payload = kind==='multipart' ? {
      headers:{ 'content-type':'multipart/form-data; boundary=abc123' },
      body:'--abc123\r\nContent-Disposition: form-data; name="List-Unsubscribe"\r\n\r\nOne-Click\r\n--abc123--\r\n',
    } : { body:'List-Unsubscribe=One-Click' };
    const response=await handleUnsubscribe({...ordinary,...payload},f);
    expect(response.statusCode).toBe(200);
    expect(f.rows.get(alice.sub).enabled).toBe(false);
  });
});
