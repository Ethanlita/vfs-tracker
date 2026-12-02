import { beforeEach, describe, expect, it } from 'vitest';
import { runAssistantStore } from '../../../lambda-functions/gemini-proxy/assistantStore.mjs';

function memory() {
    const accounts = new Map(), events = new Map();
    for (const person of ['alice','bob']) accounts.set(person,{revision:0,plans:[],session:null});
    return {
        accounts, events,
        async readState(owner) { return structuredClone(accounts.get(owner)); },
        async saveState(owner,revision,next) {
            if (accounts.get(owner).revision !== revision) return false;
            accounts.set(owner,structuredClone(next));
            return true;
        },
        async *eventPages(owner) {
            for (const item of events.values()) if (item.userId === owner) yield [item];
        },
        async readEvent(owner,key) { return events.get(owner + '/' + key) || null; },
        async insertEvent(item) {
            const key = item.userId + '/' + item.eventId;
            if (events.has(key)) return events.get(key);
            events.set(key,structuredClone(item)); return null;
        },
    };
}

describe('private assistant workspace', () => {
    let store;
    const clock = () => new Date('2026-12-01T23:45:00Z');
    const call = (action,input = {},owner = 'alice') => runAssistantStore(owner,action,input,{store,now:clock});
    const plan = {id:'plan-1',title:'语调与回听',days:[7,1],items:[{id:'tone',exerciseId:'pitch',title:'短句'}]};
    const session = {id:'plan1-day1',date:'2026-12-01',planId:plan.id,items:plan.items,completedItemIds:[],activeItemId:'tone'};
    const link = {sessionId:session.id,itemId:'tone',planId:plan.id};
    const event = {requestId:'try-1',type:'self_practice',date:session.date,details:{practiceContent:'读短句',effort:'easy'},link};
    const open = async () => {
        await call('plan.create',{expectedRevision:0,plan});
        return call('session.save',{expectedRevision:1,session});
    };
    beforeEach(() => { store = memory(); });

    it('creates, edits and removes a plan without rewriting an in-progress snapshot', async () => {
        await open();
        expect(await call('plan.update',{expectedRevision:2,plan:{...plan,title:'更新'}})).toMatchObject({revision:3,plans:[{title:'更新'}]});
        expect(await call('plan.delete',{expectedRevision:3,planId:plan.id})).toMatchObject({plans:[],session:{id:session.id}});
        await expect(call('session.clear',{expectedRevision:2})).rejects.toMatchObject({status:409});
        expect(await call('session.clear',{expectedRevision:4})).toMatchObject({revision:5,session:null});
    });

    it('records one completed item and returns the same receipt after a lost response or stale tab', async () => {
        await open();
        await expect(call('session.save',{expectedRevision:2,session:{...session,activeItemId:null,completedItemIds:['tone']}}))
            .rejects.toMatchObject({code:'completion_event_missing'});
        const first = await call('events.record',event);
        const second = await call('events.record',{...event,requestId:'other-tab'});
        expect(first).toEqual(second);
        await call('session.save',{expectedRevision:2,session:{...session,activeItemId:null,completedItemIds:['tone']}});
        await call('session.clear',{expectedRevision:3});
        expect(await call('events.record',event)).toEqual(first);
        expect(store.events.size).toBe(1);
        expect([...store.events.values()][0]).toMatchObject({userId:'alice',visibility:'private',status:'private'});
        await expect(call('events.record',{...event,details:{practiceContent:'新内容'}})).rejects.toMatchObject({status:409});
        expect((await call('events.query',{sessionId:session.id})).events[0]).toMatchObject({link,eventId:first.eventId});
        expect(await call('events.query',{},'bob')).toMatchObject({events:[],total:0});
    });

    it('uses the same idempotency key independently per account, and rejects client owner and file references', async () => {
        const test = {requestId:'r',type:'hospital_test',date:'2026-11-30',details:{location:'医院',fundamentalFrequency:204}};
        const a = await call('events.record',test);
        expect((await call('events.record',test,'bob')).eventId).not.toBe(a.eventId);
        await expect(call('events.query',{userId:'bob'})).rejects.toMatchObject({status:400});
        await expect(call('events.record',{...test,details:{...test.details,attachments:['private-file-key']}})).rejects.toMatchObject({status:400});
        await expect(call('events.record',{...test,date:'2026-02-31'})).rejects.toMatchObject({status:400});
        await expect(call('events.record',{...test,details:{notes:'missing hospital'}})).rejects.toMatchObject({status:400});
        await expect(call('events.record',test,'')).rejects.toMatchObject({status:401});
    });

    it('retains nullable per-material metrics and differentiates a voiced interval from MPT', async () => {
        const rounds=[{id:'r1',itemId:'tone',materialId:'sentence-1',usable:true,
            metrics:{f0MedianHz:198,f0P10Hz:null,f0P90Hz:223,longestVoicedSec:0.8,durationSeconds:1.5}}];
        await call('events.record',{requestId:'test-1',date:session.date,type:'self_test',details:{rounds}});
        expect((await call('events.query',{})).events[0].details.rounds).toEqual(rounds);
        await expect(call('events.record',{requestId:'test-2',date:session.date,type:'self_test',
            details:{rounds:[{...rounds[0],metrics:{f0MedianHz:-5}}]}})).rejects.toMatchObject({status:400});
    });

    it('reads pages, normalizes historical types and local dates, and skips raw attachment paths', async () => {
        for (const [i,date] of ['2026-11-30T16:30:00Z','2026-12-01','2026-12-02'].entries())
            store.events.set('alice/'+i,{userId:'alice',eventId:String(i),date,type:'self-test',
                details:{fundamentalFrequency:200,full_metrics:{reading:{f0_mean:201},report_key:'SECRET'},attachments:['SECRET']}});
        const query = {types:['self_test'],from:'2026-12-01',to:'2026-12-01',timeZone:'Asia/Tokyo',limit:1};
        expect((await call('events.query')).total).toBe(2);
        expect((await call('events.query',{timeZone:'Asia/Tokyo'})).total).toBe(3);
        const first = await call('events.query',query);
        const second = await call('events.query',{...query,cursor:first.nextCursor});
        expect([first.total,second.total]).toEqual([2,2]);
        expect([first.events[0].eventId,second.events[0].eventId]).toEqual(['1','0']);
        expect(first.events[0].details.taskMeasures.reading.f0_mean).toBe(201);
        expect(second.nextCursor).toBeNull();
        expect(JSON.stringify(first)).not.toContain('SECRET');
    });

    it('rejects a stale edit in a concurrent state update', async () => {
        const writes = await Promise.allSettled([call('plan.create',{expectedRevision:0,plan}),
            call('plan.create',{expectedRevision:0,plan:{...plan,id:'second'}})]);
        expect(writes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
        expect(writes.find(result => result.status === 'rejected').reason.status).toBe(409);
        expect((await call('state.get')).plans).toHaveLength(1);
    });
});
