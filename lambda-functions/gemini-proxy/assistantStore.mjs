/** Private plan, active session and event tools. Authentication is supplied by the proxy. */
import { createHash } from 'node:crypto';
import { ASSISTANT_EXERCISES } from './assistantExercises.mjs';

const identifier = /^[A-Za-z0-9_-]{1,96}$/;
const types = new Set(['self_test', 'hospital_test', 'voice_training', 'self_practice', 'surgery', 'feeling_log']);
const allowedWrites = new Set(['self_test', 'hospital_test', 'self_practice', 'voice_training', 'feeling_log', 'surgery']);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const present = value => value !== undefined && value !== null;
const freshState = () => ({ revision: 0, plans: [], session: null });
let database;

function failure(code, status = 400) {
    const error = new Error(code);
    error.code = code;
    error.status = status;
    throw error;
}
function requireValue(condition, code = 'invalid_assistant_input') {
    if (!condition) failure(code);
}
function shape(object, fields) {
    requireValue(isObject(object) && Object.keys(object).every(key => fields.includes(key)));
}
function id(value) {
    requireValue(typeof value === 'string' && identifier.test(value));
    return value;
}
function words(value, max = 240) {
    requireValue(typeof value === 'string' && value.trim().length > 0 && value.length <= max);
    return value.trim();
}
function calendarDay(value) {
    requireValue(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value));
    const parsed = new Date(value + 'T00:00:00.000Z');
    requireValue(Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value);
    return value;
}
function distinct(values) {
    requireValue(new Set(values).size === values.length);
    return values;
}
function boundedArray(value, max) {
    requireValue(Array.isArray(value) && value.length <= max);
    return value;
}
function items(rows) {
    const list = boundedArray(rows, 30).map(row => {
        shape(row, ['id', 'exerciseId', 'title']);
        return { id: id(row.id), exerciseId: id(row.exerciseId), title: words(row.title, 120) };
    });
    requireValue(list.length > 0);
    distinct(list.map(row => row.id));
    return list;
}
function plan(value) {
    shape(value, ['id', 'title', 'items', 'days']);
    const result = { id: id(value.id), title: words(value.title, 120), items: items(value.items) };
    if (present(value.days)) {
        const days = distinct(boundedArray(value.days, 7));
        requireValue(days.length && days.every(day => Number.isInteger(day) && day >= 1 && day <= 7));
        result.days = [...days].sort((a, b) => a - b);
    }
    return result;
}
const roundFields = ['id', 'itemId', 'materialId', 'algorithmVersion', 'usable', 'status', 'createdAt', 'recordingId', 'metrics'];
function round(value) {
    shape(value, roundFields);
    const result = { id: id(value.id), itemId: id(value.itemId) };
    for (const key of ['materialId', 'recordingId']) if (present(value[key])) result[key] = id(value[key]);
    for (const key of ['algorithmVersion','status']) if (present(value[key])) result[key] = words(value[key], 100);
    if (present(value.metrics)) result.metrics = detailField('metrics', value.metrics);
    if (present(value.usable)) {
        requireValue(typeof value.usable === 'boolean');
        result.usable = value.usable;
    }
    if (present(value.createdAt)) {
        requireValue(typeof value.createdAt === 'string' && value.createdAt.length <= 35 && Number.isFinite(Date.parse(value.createdAt)));
        result.createdAt = value.createdAt;
    }
    return result;
}
function rounds(value) {
    const result = boundedArray(value, 120).map(round);
    distinct(result.map(row => row.id));
    return result;
}
function session(value) {
    shape(value, ['id','date','planId','items','completedItemIds','activeItemId','skill','materialId','rounds']);
    const result = { id: id(value.id), date: calendarDay(value.date), items: items(value.items),
        completedItemIds: distinct(boundedArray(value.completedItemIds || [], 30).map(id)) };
    const available = new Set(result.items.map(row => row.id));
    requireValue(result.completedItemIds.every(key => available.has(key)));
    for (const key of ['planId','skill','materialId','activeItemId']) if (present(value[key])) result[key] = id(value[key]);
    if (result.activeItemId) requireValue(available.has(result.activeItemId) && !result.completedItemIds.includes(result.activeItemId));
    if (present(value.rounds)) {
        result.rounds = rounds(value.rounds);
        requireValue(result.rounds.every(row => available.has(row.itemId)));
    }
    return result;
}

const textFields = ['location','equipmentUsed','notes','practiceContent','trainingContent','selfPracticeContent','voiceStatus',
    'feelings','content','references','appUsed','customLocation','doctor','customDoctor','surgeryMethod','instructor','customSoundDetail','customVoicingDetail',
    'exerciseId','materialId','algorithmVersion','effort','preference'];
const numericRules = {
    fundamentalFrequency:[0,5000], jitter:[0,100], shimmer:[0,100], hnr:[-120,120],
    mptSeconds:[0,3600], durationSeconds:[0,86400], coverage:[0,1],
};
const metricRules = {
    f0MedianHz:[0,5000], f0MeanHz:[0,5000], f0P5Hz:[0,5000], f0P95Hz:[0,5000], f0P10Hz:[0,5000], f0P90Hz:[0,5000],
    longestVoicedSec:[0,3600],durationSeconds:[0,86400],
    pitchDeltaSt:[-96,96], levelDeltaDb:[-160,160], relativeLevelDb:[-160,10], coverage:[0,1], mptSeconds:[0,3600],
};
const nestedRules = { metrics: metricRules, pitch: {min:[0,5000],max:[0,5000]}, formants: {f1:[0,15000],f2:[0,15000],f3:[0,15000]} };
const detailFields = [...textFields,...Object.keys(numericRules),...Object.keys(nestedRules),'sound','voicing','hasInstructor','rounds'];

function number(value, [min, max]) {
    if (value === null) return null;
    const normalized = typeof value === 'string' && value.trim() ? Number(value) : value;
    requireValue(Number.isFinite(normalized) && normalized >= min && normalized <= max);
    return normalized;
}
function detailField(key, value) {
    if (textFields.includes(key)) return words(value, key === 'notes' || key === 'feelings' || key === 'content' || key.endsWith('Content') ? 1500 : 200);
    if (Object.hasOwn(numericRules, key)) return number(value, numericRules[key]);
    if (Object.hasOwn(nestedRules, key)) {
        if (value === null) return null;
        const rules = nestedRules[key];
        shape(value, Object.keys(rules));
        return Object.fromEntries(Object.entries(value).map(([name, val]) => [name, number(val, rules[name])]));
    }
    if (key === 'hasInstructor') {
        requireValue(typeof value === 'boolean');
        return value;
    }
    if (key === 'sound' || key === 'voicing') return Array.isArray(value) ? boundedArray(value, 8).map(v => words(v,100)) : words(value,100);
    if (key === 'rounds') return rounds(value);
}
function eventDetails(data, type, writing) {
    requireValue(isObject(data));
    if (writing) shape(data, detailFields);
    const out = {};
    for (const key of detailFields) {
        if (!Object.hasOwn(data, key)) continue;
        try { out[key] = detailField(key, data[key]); }
        catch (error) { if (writing) throw error; }
    }
    if (writing) {
        requireValue(Object.keys(out).length > 0);
        if (type === 'hospital_test') requireValue(Boolean(out.location));
        if (type === 'self_practice') requireValue(Boolean(out.practiceContent));
        if (type === 'voice_training') requireValue(Boolean(out.trainingContent));
        if (type === 'feeling_log') requireValue(Boolean(out.content || out.feelings || out.notes));
        if (type === 'surgery') requireValue(Boolean(out.location && out.doctor));
        if (type === 'self_test') requireValue([out.notes, out.fundamentalFrequency, out.mptSeconds, out.hnr, out.jitter, out.shimmer,
            ...Object.values(out.metrics || {}), ...Object.values(out.formants || {}), ...Object.values(out.pitch || {}),
            ...(out.rounds || []).flatMap(r => Object.values(r.metrics || {}))].some(present));
    }
    return out;
}
function link(value) {
    shape(value, ['sessionId','itemId','planId']);
    const out = { sessionId: id(value.sessionId), itemId: id(value.itemId) };
    if (present(value.planId)) out.planId = id(value.planId);
    return out;
}
function digest(object) {
    return createHash('sha256').update(JSON.stringify(object)).digest('hex');
}
function linkedId(owner, pair) {
    return 'event_' + digest(['assistant-item-v1', owner, pair.sessionId, pair.itemId]);
}
function canonical(value) {
    if (Array.isArray(value)) return value.map(canonical);
    if (!isObject(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

function measurementContext(data) {
    const source = data?.f0Measurement;
    const result = {};
    if (isObject(source)) {
        const meta = {};
        for (const key of ['task','material','algorithmVersion','statistic','coverageBasis'])
            if (typeof source[key] === 'string') meta[key] = source[key].slice(0,100);
        if (Number.isFinite(source.coverage)) meta.coverage = source.coverage;
        if (typeof source.reliable === 'boolean') meta.reliable = source.reliable;
        if (Object.keys(meta).length) result.f0Measurement = meta;
    }
    const full = data?.full_metrics;
    if (isObject(full)) {
        const tasks = {};
        for (const task of ['reading','spontaneous','sustained']) {
            if (!isObject(full[task])) continue;
            const row = {};
            for (const key of ['f0_mean','duration_s','voiced_ratio','mpt_s','jitter_pct','shimmer_pct','hnr_db'])
                if (Number.isFinite(full[task][key])) row[key] = full[task][key];
            const stats = full[task].f0_stats;
            if (isObject(stats)) {
                const values = Object.fromEntries(['median','p05','p95'].filter(k => Number.isFinite(stats[k])).map(k => [k,stats[k]]));
                if (Object.keys(values).length) row.f0_stats = values;
            }
            if (Object.keys(row).length) tasks[task] = row;
        }
        if (Object.keys(tasks).length) {
            if (typeof full.measurement_version === 'string') tasks.measurement_version = full.measurement_version.slice(0,100);
            result.taskMeasures = tasks;
        }
    }
    return result;
}
function historyDay(value, formatter) {
    if (typeof value !== 'string') return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        try { return calendarDay(value); } catch { return null; }
    }
    const timestamp = new Date(value);
    if (!Number.isFinite(timestamp.getTime())) return null;
    if (!formatter) return timestamp.toISOString().slice(0,10);
    const parts = Object.fromEntries(formatter.formatToParts(timestamp).map(x => [x.type,x.value]));
    return [parts.year, parts.month, parts.day].join('-');
}
// History counts events. Each event contributes at most one explicit median per comparable group.
function pitchMeasurements(details, type) {
    const known = value => typeof value === 'string' && value.trim().length <= 120 &&
        !['','unknown','unspecified','未指定','未知'].includes(value.trim().toLowerCase());
    const points = new Map();
    let hasMedian = false, lacksMetadata = false;
    const add = (hz, task, materialId, algorithmVersion, exerciseId = null) => {
        if (!Number.isFinite(hz) || hz <= 0 || hz > 5000) return;
        hasMedian = true;
        if (![task, materialId, algorithmVersion].every(known)) {
            lacksMetadata = true;
            return;
        }
        const key = JSON.stringify([type,task,exerciseId,materialId,algorithmVersion]);
        points.set(key,{task,materialId,algorithmVersion,exerciseId,hz});
    };

    const full = details.full_metrics;
    if (isObject(full)) {
        // 2.1 is the first online report with a documented, common filtered-AC trajectory.
        // Its MPT procedure specifies /a/. Reading can use different passages; the old event
        // writer does not save the selected passage ID. Raw filenames do not identify materials.
        const native = type === 'self_test' && details.appUsed === 'VFS Tracker Online Analysis';
        const version = native && full.measurement_version === '2.1' ? 'praat-v2.1-filtered-ac' : null;
        const meta = details.f0Measurement || {};
        for (const task of ['reading','spontaneous','sustained']) {
            const data = full[task];
            if (!isObject(data) || data.error || data.voiced_frame_count === 0) continue;
            let material;
            if (task === 'reading') material = data.passageId ?? (meta.task === 'reading' ? meta.material : null);
            if (task === 'spontaneous') material = meta.task === task ? meta.material : 'free-speech';
            if (task === 'sustained') material = 'a';
            add(data.f0_stats?.median,task,material,version);
        }
    } else {
        const exerciseId = known(details.exerciseId) ? details.exerciseId : null;
        const addAssistant = sample => add(sample.metrics?.f0MedianHz,exerciseId || type,
            sample.materialId,sample.algorithmVersion,exerciseId);
        // Rounds are append-ordered; take the last usable median per material, with the
        // persisted event-level summary authoritative if it mirrors the last round.
        if (Array.isArray(details.rounds)) {
            for (const round of details.rounds) if (isObject(round) && round.usable === true) addAssistant(round);
        }
        addAssistant(details);
    }
    return {points,hasMedian,lacksMetadata};
}

const historyOrder = (a,b) => b.date.localeCompare(a.date) || b.eventId.localeCompare(a.eventId);
async function queryHistory(store, owner, input, now, summarize = false) {
    shape(input, ['from','to','types','limit','sessionId','planId','cursor','timeZone']);
    for (const key of ['from','to']) if (present(input[key])) calendarDay(input[key]);
    if (input.from && input.to) requireValue(input.from <= input.to);
    const filter = input.types === undefined ? null : new Set(boundedArray(input.types,6));
    if (filter) requireValue([...filter].every(type => types.has(type)));
    const limit = input.limit ?? 30;
    requireValue(Number.isSafeInteger(limit) && limit > 0 && limit <= 100);
    for (const key of ['sessionId','planId']) if (present(input[key])) id(input[key]);
    let cursor;
    if (input.cursor) {
        shape(input.cursor,['date','eventId']);
        cursor = {date: calendarDay(input.cursor.date), eventId: words(input.cursor.eventId, 256)};
    }
    let formatter;
    if (present(input.timeZone)) {
        try { formatter = new Intl.DateTimeFormat('en-US', {timeZone: words(input.timeZone,80), year:'numeric',month:'2-digit',day:'2-digit'}); }
        catch { failure('invalid_time_zone'); }
    }
    const through = input.to || historyDay(now, formatter);
    const picked = [];
    const counts = {}, activeDays = new Set(), pitch = new Map();
    let ungroupedPitch = 0, missingPitch = 0;
    let total = 0;
    for await (const page of store.eventPages(owner)) {
        for (const row of page) {
            if (row.userId !== owner || typeof row.eventId !== 'string') continue;
            const type = row.type?.replaceAll?.('-', '_');
            const date = historyDay(row.date, formatter);
            if (!types.has(type) || !date || (filter && !filter.has(type)) || (input.from && date < input.from) || date > through) continue;
            const related = row.details?.assistantLink;
            if ((input.sessionId && related?.sessionId !== input.sessionId) || (input.planId && related?.planId !== input.planId)) continue;
            total++;
            if (summarize) {
                counts[type] = (counts[type] || 0) + 1;
                activeDays.add(date);
                const {points,hasMedian,lacksMetadata} = pitchMeasurements(row.details || {},type);
                if (!hasMedian) missingPitch++;
                if (lacksMetadata) ungroupedPitch++;
                for (const [key,{hz,...dimensions}] of points) {
                    const group = pitch.get(key) || {type,...dimensions,count:0,sum:0,first:null,last:null};
                    const point = {date,eventId:row.eventId,hz};
                    group.count++; group.sum += hz;
                    if (!group.first || historyOrder(point,group.first)>0) group.first=point;
                    if (!group.last || historyOrder(point,group.last)<0) group.last=point;
                    pitch.set(key,group);
                }
                continue;
            }
            if (cursor && historyOrder({date,eventId:row.eventId},cursor) <= 0) continue;
            const raw = isObject(row.details) ? row.details : {};
            const details = { ...eventDetails(raw,type,false), ...measurementContext(raw) };
            for (const [legacy,current] of [['feeling','content'],['note','notes']])
                if (!details[current] && typeof raw[legacy] === 'string') details[current] = raw[legacy].slice(0,1500);
            const entry = {eventId:row.eventId,type,date,details};
            if (row.visibility === 'private') entry.visibility = 'private';
            if (related && row.visibility === 'private') {
                try { entry.link = link(related); } catch { /* Ignore malformed legacy linkage. */ }
            }
            picked.push(entry);
        }
        picked.sort(historyOrder);
        if (picked.length > limit + 1) picked.length = limit + 1;
    }
    if (summarize) {
        const sorted = [...pitch.values()].sort((a,b)=>historyOrder(a.last,b.last));
        return {from:input.from || null,through,total,counts,activeDays:activeDays.size,
            missingMedianF0:missingPitch,missingMeasurementMetadata:ungroupedPitch,groupCount:sorted.length,
            pitchGroups:sorted.slice(0,12).map(({sum,...g})=>({...g,meanOfEventMediansHz:Math.round(sum/g.count*10)/10}))};
    }
    const events = picked.slice(0,limit);
    const last = events.at(-1);
    return {events,total,nextCursor:picked.length > limit ? {date:last.date,eventId:last.eventId} : null};
}

/** 校验当前录音卡的测量或呼吸卡的三步自评，确保事件参数只来自同一卡片。 */
export function validatePracticeRecord(candidate) {
    shape(candidate, ['skill','input','steps','breathing']);
    const {skill,input} = candidate;
    requireValue(['interactive_practice','interactive_test','sentence_analysis'].includes(skill));
    shape(input, ['requestId','type','date','details','link']);
    const type = skill === 'interactive_practice' ? 'self_practice' : 'self_test';
    requireValue(input.type === type);
    shape(input.details, ['notes','practiceContent','exerciseId','materialId','algorithmVersion',
        'durationSeconds','coverage','metrics','effort','preference','rounds']);
    const details = eventDetails(input.details, type, true);
    const exercise = ASSISTANT_EXERCISES.find(card => card.id === details.exerciseId);
    let itemId;
    if (skill === 'interactive_practice' && exercise?.mode === 'breathing') {
        // 呼吸卡以本人完成三步及选择体感为准，没有可验证的音频或声学指标。
        shape(candidate.breathing, ['itemId','completedSteps']);
        shape(details, ['notes','practiceContent','exerciseId','effort','rounds']);
        requireValue(candidate.breathing.completedSteps === 3 && ['easy','some'].includes(details.effort));
        requireValue(candidate.steps === undefined && Array.isArray(details.rounds) && !details.rounds.length);
        itemId = id(candidate.breathing.itemId);
    } else {
        requireValue(candidate.breathing === undefined);
        const measured = (details.rounds || []).filter(row => row.usable && row.status === 'analyzed' &&
            row.metrics?.durationSeconds > 0 && Number.isFinite(row.metrics.relativeLevelDb) && row.algorithmVersion);
        requireValue(measured.length && !['pain','high'].includes(details.effort));
        itemId = measured[0].itemId;
        requireValue(details.rounds.every(row => row.itemId === itemId));
        requireValue(measured.some(row => row.materialId === details.materialId && row.algorithmVersion === details.algorithmVersion));
        if (skill === 'interactive_test') requireValue(['a','i','u','wuxi'].every(m => measured.some(row => row.materialId === m)));
        if (skill === 'sentence_analysis') requireValue(measured.every(row => row.materialId === 'wuxi'));
        if (skill === 'interactive_practice') {
            requireValue(exercise && exercise.mode !== 'breathing' && measured.length >= (exercise.minimumTakes || 1));
            requireValue(measured.every(row => row.materialId === exercise.materialId));
        }
        if (skill === 'interactive_practice' && ['scale','onset'].includes(exercise.mode)) {
            const scale = exercise.mode === 'scale';
            const n = scale ? exercise.direction === 'both' ? 5 : 3 : 2;
            requireValue(Array.isArray(candidate.steps) && candidate.steps.length === n);
            const ids = candidate.steps.map((step,i) => {
                shape(step,['id','step','anchor']);
                const row = measured.find(r => r.id === step.id);
                requireValue(step.step === i && row && (!scale || row.metrics.f0MedianHz > 0));
                if (scale && i > 0) requireValue(step.anchor === candidate.steps[0].id);
                return row.id;
            });
            distinct(ids);
        } else requireValue(candidate.steps === undefined);
    }
    const normalized = {type, requestId:id(input.requestId), date:calendarDay(input.date), details};
    if (input.link) {
        normalized.link = link(input.link);
        requireValue(normalized.link.itemId === itemId);
    }
    return {skill, input:normalized, ...(candidate.breathing ? {breathing:{completedSteps:3,itemId}} : {})};
}

async function recordEvent(store, owner, input, now) {
    shape(input,['requestId','type','date','details','link']);
    const requestId = id(input.requestId);
    requireValue(allowedWrites.has(input.type));
    const date = calendarDay(input.date);
    const details = eventDetails(input.details, input.type, true);
    const paired = input.link ? link(input.link) : null;
    const eventId = paired ? linkedId(owner, paired) : 'event_' + digest(['assistant-event-v1',owner,requestId]);
    if (paired) {
        requireValue(input.type === 'self_practice' || input.type === 'self_test');
        details.assistantLink = paired;
    }
    const receipt = {eventId,type:input.type,date,visibility:'private', ...(paired ? {link:paired} : {})};
    const item = {userId:owner,eventId,type:input.type,date,details,status:'private',visibility:'private',createdAt:now,updatedAt:now};
    const compare = old => {
        if (old.userId !== owner || old.visibility !== 'private' || old.eventId !== eventId || old.type !== item.type ||
            old.date !== date || digest(canonical(old.details)) !== digest(canonical(details))) failure('idempotency_conflict',409);
        return receipt;
    };
    if (paired) {
        // A lost response may be retried after the original session was completed or replaced.
        const previous = await store.readEvent(owner,eventId);
        if (previous) return compare(previous);
        const current = (await store.readState(owner)).session;
        const target = current?.items.find(x => x.id === paired.itemId);
        requireValue(current && current.id === paired.sessionId && current.date === date && target &&
            (current.planId || null) === (paired.planId || null), 'invalid_session_item');
    }
    const existing = await store.insertEvent(item);
    return existing ? compare(existing) : receipt;
}
async function changeState(store, owner, action, input) {
    const allowed = {
        'plan.create':['expectedRevision','plan'], 'plan.update':['expectedRevision','plan'], 'plan.delete':['expectedRevision','planId'],
        'session.save':['expectedRevision','session'], 'session.clear':['expectedRevision'],
    };
    if (!Object.hasOwn(allowed,action)) failure('unknown_assistant_action',400);
    shape(input, allowed[action]);
    requireValue(Number.isSafeInteger(input.expectedRevision) && input.expectedRevision >= 0);
    const current = await store.readState(owner);
    if (current.revision !== input.expectedRevision) failure('revision_conflict',409);
    const next = { ...current, revision:current.revision + 1 };
    if (action === 'plan.create' || action === 'plan.update') {
        const value = plan(input.plan);
        const found = current.plans.findIndex(p => p.id === value.id);
        if (action === 'plan.create' && found !== -1) failure('plan_exists',409);
        if (action === 'plan.update' && found === -1) failure('plan_not_found',404);
        if (found < 0 && current.plans.length >= 20) failure('plan_limit',409);
        next.plans = found < 0 ? [...current.plans,value] : current.plans.map(p => p.id === value.id ? value : p);
    } else if (action === 'plan.delete') {
        const target = id(input.planId);
        next.plans = current.plans.filter(p => p.id !== target);
        if (next.plans.length === current.plans.length) failure('plan_not_found',404);
        // A running session retains the snapshot the user started, even when its plan is removed.
    } else if (action === 'session.clear') next.session = null;
    else {
        const value = session(input.session);
        const ongoing = current.session?.id === value.id ? current.session : null;
        if (value.planId && !ongoing && !current.plans.some(p => p.id === value.planId)) failure('plan_not_found',404);
        if (ongoing && (ongoing.date !== value.date || (ongoing.planId || null) !== (value.planId || null))) failure('invalid_session_identity',409);
        if (ongoing && !ongoing.completedItemIds.every(key => value.completedItemIds.includes(key))) failure('completed_item_removed',409);
        for (const itemId of value.completedItemIds.filter(key => !ongoing?.completedItemIds.includes(key))) {
            const event = await store.readEvent(owner,linkedId(owner,{sessionId:value.id,itemId}));
            if (!event || event.userId !== owner || event.visibility !== 'private' || event.date !== value.date) failure('completion_event_missing',409);
        }
        next.session = value;
    }
    if (Buffer.byteLength(JSON.stringify(next),'utf8') > 96000) failure('assistant_state_too_large',413);
    if (!await store.saveState(owner,current.revision,next)) failure('revision_conflict',409);
    return next;
}

/** Only the verified Cognito subject reaches this argument. All resource IDs are scoped by that subject. */
export async function runAssistantStore(owner, action, input = {}, options = {}) {
    if (typeof owner !== 'string' || !owner.length || owner.length > 200) failure('unauthorized',401);
    const store = options.store || await (database ||= loadDatabase().catch(error => { database = null; throw error; }));
    if (action === 'state.get') {
        shape(input,[]);
        return store.readState(owner);
    }
    const now = options.now || (() => new Date());
    if (action === 'events.summary') return queryHistory(store,owner,input,now().toISOString(),true);
    if (action === 'events.query') return queryHistory(store,owner,input,now().toISOString());
    if (action === 'events.record') return recordEvent(store,owner,input,now().toISOString());
    return changeState(store,owner,action,input);
}

async function loadDatabase() {
    const [{ DynamoDBClient, GetItemCommand, UpdateItemCommand, QueryCommand, PutItemCommand }, {marshall,unmarshall}] =
        await Promise.all([import('@aws-sdk/client-dynamodb'), import('@aws-sdk/util-dynamodb')]);
    const db = new DynamoDBClient({});
    const users = process.env.USERS_TABLE || 'VoiceFemUsers';
    const events = process.env.EVENTS_TABLE || 'VoiceFemEvents';
    async function readEvent(owner,eventId) {
        const result = await db.send(new GetItemCommand({TableName:events, Key:marshall({userId:owner,eventId}), ConsistentRead:true}));
        return result.Item ? unmarshall(result.Item) : null;
    }
    return {
        async readState(owner) {
            const result = await db.send(new GetItemCommand({
                TableName:users,Key:marshall({userId:owner}),ConsistentRead:true,
                ProjectionExpression:'#user,#state,#revision',
                ExpressionAttributeNames:{'#user':'userId','#state':'assistantWorkspace','#revision':'assistantRevision'},
            }));
            if (!result.Item) failure('assistant_profile_required',409);
            const account = unmarshall(result.Item);
            return account.assistantWorkspace ? {...account.assistantWorkspace,revision:account.assistantRevision} : freshState();
        },
        async saveState(owner,revision,next) {
            const named = {'#state':'assistantWorkspace','#revision':'assistantRevision','#user':'userId'};
            const values = {':state':{plans:next.plans,session:next.session},':next':next.revision,':prior':revision};
            const lock = revision ? '#revision = :prior' : '(attribute_not_exists(#revision) OR #revision = :prior)';
            try {
                await db.send(new UpdateItemCommand({
                    TableName:users, Key:marshall({userId:owner}), UpdateExpression:'SET #state = :state, #revision = :next',
                    ConditionExpression:'attribute_exists(#user) AND ' + lock, ExpressionAttributeNames:named,
                    ExpressionAttributeValues:marshall(values),
                }));
                return true;
            } catch (error) {
                if (error.name === 'ConditionalCheckFailedException') return false;
                throw error;
            }
        },
        async *eventPages(owner) {
            let start;
            do {
                const page = await db.send(new QueryCommand({TableName:events,
                    KeyConditionExpression:'#user = :user',ExpressionAttributeValues:marshall({':user':owner}),
                    ProjectionExpression:'#user,eventId,#type,#date,details,#visibility',
                    ExpressionAttributeNames:{'#user':'userId','#type':'type','#date':'date','#visibility':'visibility'},
                    ConsistentRead:true,...(start ? {ExclusiveStartKey:start} : {}),
                }));
                yield (page.Items || []).map(item => unmarshall(item));
                start = page.LastEvaluatedKey;
            } while (start && Object.keys(start).length);
        },
        readEvent,
        async insertEvent(item) {
            try {
                await db.send(new PutItemCommand({TableName:events,Item:marshall(item),
                    ConditionExpression:'attribute_not_exists(userId) AND attribute_not_exists(eventId)',
                    ReturnValuesOnConditionCheckFailure:'ALL_OLD',
                }));
                return null;
            } catch (error) {
                if (error.name !== 'ConditionalCheckFailedException') throw error;
                const existing = error.Item ? unmarshall(error.Item) : await readEvent(item.userId,item.eventId);
                if (!existing) failure('event_changed',409);
                return existing;
            }
        },
    };
}
