// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { occurrenceDay, nextReminderAt, deliveryConfigured } from '../../../lambda-functions/practice-reminders/schedule.mjs';
import { deliverDue, verifiedDestination } from '../../../lambda-functions/practice-reminders/delivery.mjs';

const utc = Date.parse;
const env = {
  PRACTICE_REMINDERS_TABLE: 'test-reminders',
  PRACTICE_REMINDERS_FROM: 'training@example.org',
  PRACTICE_REMINDERS_POOL_ID: 'pool',
  PRACTICE_REMINDERS_APP_URL: 'https://app.example.org/mypage?tab=practice#practice-reminder',
  PRACTICE_REMINDERS_UNSUBSCRIBE_URL: 'https://api.example.org/practice-reminders/unsubscribe'
};
const at = utc('2026-06-14T12:00:00Z');
const token = 'a'.repeat(43);

function record(id) {
  return {ownerId:id, cognitoUsername:id + '-identity', revision:1, enabled:true, dueBucket:'daily',
    nextAt:at, time:'12:00', timeZone:'UTC', unsubscribeToken:token};
}

function fixture(...items) {
  const rows = new Map(items.map(item => [item.ownerId, {...item}]));
  let now = at, seq = 0;
  const messages = [], req = [];
  const deps = {
    clock: () => now, sleep: async delay => {now+=delay;}, makeId: () => 'claim-' + ++seq,
    address: async () => 'verified@example.org',
    send: async message => { messages.push(message); return { MessageId:'test-receipt' }; },
    store: {
      async due(cutoff, cursor) {
        req.push(cursor || 'first');
        const result = items.filter(item => item.nextAt <= cutoff).map(({ownerId,nextAt}) => ({ownerId,nextAt}));
        // Stable mock GSI can retain old rows after an update.
        const index = cursor || 0;
        return { rows: result.slice(index,index+1), cursor: index+1 < result.length ? index+1 : undefined };
      },
      async get(id) { return rows.has(id) ? {...rows.get(id)} : null; },
      async change(previous, patch, claimId) {
        const row=rows.get(previous.ownerId);
        if (!row?.enabled || row.revision!==previous.revision || row.nextAt!==previous.nextAt ||
            (claimId && row.deliveryId!==claimId)) return false;
        for (const [key,value] of Object.entries(patch)) {
          if (value===null) delete row[key]; else row[key]=value;
        }
        return true;
      }
    }
  };
  return { deps,rows,messages,req,setNow:x=>{now=x;},tick:()=>deliverDue(deps,env) };
}

describe('daily reminder local calendar', () => {
  it('selects the earlier repeated minute and advances past the spring gap, including half-hour transitions', () => {
    const next=(time,timeZone,after,lastDay) => new Date(nextReminderAt({time,timeZone,after:utc(after),lastDay})).toISOString();
    expect(next('02:30','America/New_York','2026-03-08T05:00:00Z')).toBe('2026-03-08T07:00:00.000Z');
    expect(next('01:30','America/New_York','2026-11-01T04:00:00Z')).toBe('2026-11-01T05:30:00.000Z');
    expect(next('01:30','America/New_York','2026-11-01T05:30:00Z')).toBe('2026-11-02T06:30:00.000Z');
    expect(next('02:15','Australia/Lord_Howe','2026-10-03T15:00:00Z')).toBe('2026-10-03T15:30:00.000Z');
    expect(next('08:15','Asia/Kathmandu','2026-06-14T00:00:00Z')).toBe('2026-06-14T02:30:00.000Z');
    expect(next('12:00','Pacific/Apia','2011-12-30T09:50:00Z')).toBe('2011-12-30T22:00:00.000Z');
    expect(occurrenceDay(utc('2026-01-01T00:15Z'),'America/New_York')).toBe('2025-12-31');
    expect(next('15:00','UTC','2026-06-14T09:00:00Z','2026-06-14')).toBe('2026-06-15T15:00:00.000Z');
    expect(() => next('25:00','UTC','2026-06-14')).toThrow();
    expect(() => next('12:00','nonsense/nowhere','2026-06-14')).toThrow();
  });
  it('does not enable delivery with a missing mailbox or non-HTTPS/cross-credential links', () => {
    expect(deliveryConfigured(env)).toBe(true);
    for (const change of [{PRACTICE_REMINDERS_FROM:''}, {PRACTICE_REMINDERS_FROM:'a@example.org\nBcc:b@example.org'},
      {PRACTICE_REMINDERS_APP_URL:'http://example.org'}, {PRACTICE_REMINDERS_UNSUBSCRIBE_URL:'https://user:pw@example.org'}]) {
      expect(deliveryConfigured({...env,...change})).toBe(false);
    }
  });
});

describe('SES dispatch from due index', () => {
  it('requires an enabled pool identity with the matching sub and currently verified mailbox', () => {
    const user = {Enabled:true, UserStatus:'CONFIRMED', UserAttributes:[
      {Name:'sub',Value:'owner'},{Name:'email',Value:'new@example.org'},{Name:'email_verified',Value:'true'}]};
    expect(verifiedDestination('owner',user)).toBe('new@example.org');
    expect(verifiedDestination('other',user)).toBeNull();
    expect(verifiedDestination('owner',{...user,Enabled:false})).toBeNull();
    expect(verifiedDestination('owner',{...user,UserAttributes:user.UserAttributes.slice(0,2)})).toBeNull();
  });
  it('sends one neutral message per due owner, paginates and preserves a tracked current-address receipt', async () => {
    const f=fixture(record('a'),record('b'));
    expect(await f.tick()).toMatchObject({accepted:2,errors:0});
    expect(f.req).toEqual(['first',1]);
    const first=f.messages[0],body=first.Content.Simple.Body;
    expect(first.Destination.ToAddresses).toEqual(['verified@example.org']);
    expect(body.Text.Data).toContain(env.PRACTICE_REMINDERS_APP_URL);
    expect(body.Html.Data).toContain('关闭提醒');
    expect(first.Content.Simple.Headers).toContainEqual({Name:'List-Unsubscribe-Post',Value:'List-Unsubscribe=One-Click'});
    expect(first.Content.Simple.Headers[0].Value).toContain('u=a&t='+token);
    expect(body.Text.Data).not.toMatch(/性别|医院|声带|测试成绩/);
    expect(f.rows.get('a')).toMatchObject({lastAttemptDay:'2026-06-14',deliveryStatus:'accepted',nextAt:at+86400000});
    await f.tick(); expect(f.messages).toHaveLength(2);
  });
  it('conditional claims suppress simultaneous ticks and stop an edit before dispatch', async () => {
    const f=fixture(record('a'));
    await Promise.all([f.tick(),f.tick()]); expect(f.messages).toHaveLength(1);
    const edited=fixture(record('a'));
    edited.deps.address=async () => {edited.rows.get('a').revision++; return 'verified@example.org';};
    await edited.tick(); expect(edited.messages).toHaveLength(0);
    const disabled=fixture(record('a')), change=disabled.deps.store.change;
    disabled.deps.store.change=async (...args) => {
      const won=await change(...args);
      if (args[1].deliveryStatus==='dispatching') disabled.rows.get('a').enabled=false;
      return won;
    };
    await disabled.tick(); expect(disabled.messages).toHaveLength(0);
  });
  it('drops expired local dates and missing recipients without sending', async () => {
    const f=fixture({...record('old'),nextAt:at-86400000},record('unverified'));
    f.deps.address=async ()=>null;
    const r=await f.tick();expect(r).toMatchObject({skipped:1,noVerifiedEmail:1,accepted:0});
    expect(f.rows.get('old').nextAt).toBe(at+86400000);
  });
  it('defers identity and explicit throttle failures but never repeats an ambiguous send', async () => {
    const f=fixture(record('i'),record('s'),record('x'));
    f.deps.address=async row => {if(row.ownerId==='i') throw Error('temporary');return row.ownerId+'@example.org';};
    f.deps.send=async message => {
      if(message.Destination.ToAddresses[0]==='s@example.org') throw Object.assign(Error(),{name:'TooManyRequestsException'});
      throw Error('socket reset after handoff');
    };
    expect(await f.tick()).toMatchObject({identityUnavailable:1,throttled:1,uncertain:1});
    expect(f.rows.get('i').nextAt).toBe(at+2*60000);
    expect(f.rows.get('s').lastAttemptDay).toBeUndefined();
    expect(f.rows.get('s').nextAt).toBeLessThan(at+3*60000);
    expect(f.rows.get('x')).toMatchObject({deliveryStatus:'uncertain',lastAttemptDay:'2026-06-14',nextAt:at+86400000});
  });
  it('observes remaining Lambda time before claiming a row', async () => {
    const f=fixture(record('a'));
    await deliverDue(f.deps,env,{getRemainingTimeInMillis:()=>2000});
    expect(f.messages).toHaveLength(0); expect(f.rows.get('a').nextAt).toBe(at);
  });
});
