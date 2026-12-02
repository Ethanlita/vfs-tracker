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


    it('summarizes all matching pages and keeps pitch comparisons within task, material and algorithm', async () => {
        const baseline = {exerciseId:'pitch',materialId:'sentence-a',algorithmVersion:'v1'};
        const add = (eventId, date, type, details, userId = 'alice') => {
            store.events.set(userId + '/' + eventId,{userId,eventId,date,type,details});
        };
        const pitch = (hz, extra = {}) => ({...baseline,metrics:{f0MedianHz:hz},...extra});
        add('first','2026-11-29T16:30:00Z','self-practice',pitch(150));
        for (let i = 0; i < 100; i++) add('middle-' + i,'2026-12-01','self_practice',pitch(200));
        add('last','2026-12-02','self_practice',pitch(250));
        add('material','2026-12-01','self_practice',pitch(250,{materialId:'sentence-b'}));
        add('algorithm','2026-12-01','self_practice',pitch(270,{algorithmVersion:'v2'}));
        add('exercise','2026-12-01','self_practice',pitch(210,{exerciseId:'resonance'}));
        add('test','2026-12-01','self_test',pitch(220));
        add('unknown-version','2026-12-01','self_practice',{materialId:'sentence-a',metrics:{f0MedianHz:230}});
        add('unknown-material','2026-12-01','self_practice',{algorithmVersion:'v1',metrics:{f0MedianHz:210}});
        add('mean-only','2026-12-01','self_practice',{...baseline,metrics:{f0MeanHz:999},notes:'PRIVATE NOTE'});
        add('future','2026-12-03','self_practice',pitch(450));
        add('previous','2026-11-29','self_practice',pitch(450));
        add('other-owner','2026-12-01','self_practice',pitch(450),'bob');

        // Also exercise the store boundary when a backing page contains another owner.
        const rows = [...store.events.values()].reverse();
        store.eventPages = async function* () {
            for (let i = 0; i < rows.length; i += 25) yield rows.slice(i,i + 25);
        };
        const input = {from:'2026-11-30',timeZone:'Asia/Tokyo'};
        const summary = await call('events.summary',input);
        expect(summary).toMatchObject({
            from:'2026-11-30',through:'2026-12-02',total:109,activeDays:3,groupCount:5,
            counts:{self_practice:108,self_test:1},missingMedianF0:1,missingMeasurementMetadata:2,
        });
        expect(summary.pitchGroups).toEqual(expect.arrayContaining([
            expect.objectContaining({...baseline,type:'self_practice',count:102,meanOfEventMediansHz:200,
                first:{eventId:'first',date:'2026-11-30',hz:150},last:{eventId:'last',date:'2026-12-02',hz:250}}),
            expect.objectContaining({...baseline,materialId:'sentence-b',type:'self_practice',count:1}),
            expect.objectContaining({...baseline,algorithmVersion:'v2',type:'self_practice',count:1}),
            expect.objectContaining({...baseline,exerciseId:'resonance',type:'self_practice',count:1}),
            expect.objectContaining({...baseline,type:'self_test',count:1}),
        ]));
        expect(JSON.stringify(summary)).not.toContain('PRIVATE NOTE');
        expect(await call('events.summary',{...input,to:'2026-12-01',types:['self_test']})).toMatchObject({
            through:'2026-12-01',total:1,activeDays:1,groupCount:1,pitchGroups:[{type:'self_test',count:1}],
        });
    });

    it('groups explicit medians from real online reports and leaves quick-test means in event detail', async () => {
        const save = (eventId, details, type = 'self_test') => store.events.set('alice/' + eventId,
            {userId:'alice',eventId,date:'2026-12-01',type,details});
        const userReport = (freeMedian, ahMedian) => ({
            appUsed:'VFS Tracker Online Analysis', fundamentalFrequency:231,
            f0Measurement:{task:'spontaneous',material:'free-speech',algorithmVersion:'praat-v2.1-filtered-ac',statistic:'mean'},
            full_metrics:{measurement_version:'2.1',
                spontaneous:{f0_mean:231, f0_stats:{median:freeMedian},voiced_frame_count:120},
                sustained:{f0_mean:207,f0_stats:{median:ahMedian},source_file:'take-2.wav'},
                reading:{f0_mean:260,f0_stats:{median:252}}},
        });
        save('report-1',userReport(220,200));
        save('report-2',userReport(240,210));
        save('quick',{appUsed:'VFS Tracker Fast F0 Analysis Tool', fundamentalFrequency:233,
            f0Measurement:{task:'quick',material:'unspecified',algorithmVersion:'pitchy-4.1.0-v2',statistic:'mean',reliable:true}});
        save('old',{appUsed:'VFS Tracker Online Analysis',fundamentalFrequency:197,full_metrics:{
            sustained:{f0_mean:199},spontaneous:{f0_mean:197,f0_stats:{median:188}}}});
        const assistant={materialId:'a',algorithmVersion:'mandarin-local-1.0.1'};
        save('assistant',{...assistant,metrics:{f0MedianHz:190},rounds:[
            {...assistant,usable:true,metrics:{f0MedianHz:170}},
            {...assistant,usable:true,metrics:{f0MedianHz:190}},
            {materialId:'i',algorithmVersion:assistant.algorithmVersion,usable:true,metrics:{f0MedianHz:200}},
            {materialId:'u',algorithmVersion:assistant.algorithmVersion,usable:false,metrics:{f0MedianHz:220}},
        ]});
        const result=await call('events.summary');
        expect(result).toMatchObject({total:5,counts:{self_test:5},missingMedianF0:1,
            missingMeasurementMetadata:3,groupCount:4});
        expect(result.pitchGroups).toEqual(expect.arrayContaining([
            expect.objectContaining({task:'spontaneous',materialId:'free-speech',algorithmVersion:'praat-v2.1-filtered-ac',
                count:2,meanOfEventMediansHz:230}),
            expect.objectContaining({task:'sustained',materialId:'a',count:2,meanOfEventMediansHz:205}),
            expect.objectContaining({...assistant,count:1,meanOfEventMediansHz:190}),
            expect.objectContaining({materialId:'i',algorithmVersion:assistant.algorithmVersion,count:1,meanOfEventMediansHz:200}),
        ]));
        const details=await call('events.query');
        expect(details.events.find(e=>e.eventId==='quick').details).toMatchObject({
            fundamentalFrequency:233,f0Measurement:{statistic:'mean'}});
        expect(details.events.find(e=>e.eventId==='report-1').details.taskMeasures.reading).toMatchObject({
            f0_mean:260,f0_stats:{median:252}});
    });

    it('reports the full group count when the returned comparison list is capped', async () => {
        for (let i = 0; i < 15; i++) store.events.set('alice/' + i,{
            userId:'alice',eventId:String(i),type:'self_test',date:'2026-12-01',
            details:{materialId:'sentence-' + i,algorithmVersion:'v1',metrics:{f0MedianHz:150 + i}},
        });
        const summary = await call('events.summary');
        expect(summary).toMatchObject({from:null,through:'2026-12-01',total:15,groupCount:15,activeDays:1});
        expect(summary.pitchGroups).toHaveLength(12);
        expect(summary.pitchGroups.every(row => row.exerciseId === null && row.count === 1)).toBe(true);
        expect(await call('events.summary',{},'bob')).toMatchObject({
            total:0,activeDays:0,groupCount:0,missingMedianF0:0,missingMeasurementMetadata:0,pitchGroups:[],
        });
        await expect(call('events.summary',{userId:'bob'})).rejects.toMatchObject({status:400});
        await expect(call('events.summary',{from:'2026-12-01',to:'2026-11-01'})).rejects.toMatchObject({status:400});
    });

    it('rejects a stale edit in a concurrent state update', async () => {
        const writes = await Promise.allSettled([call('plan.create',{expectedRevision:0,plan}),
            call('plan.create',{expectedRevision:0,plan:{...plan,id:'second'}})]);
        expect(writes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
        expect(writes.find(result => result.status === 'rejected').reason.status).toBe(409);
        expect((await call('state.get')).plans).toHaveLength(1);
    });
});
