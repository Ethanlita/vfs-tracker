// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { EXERCISES } from '../../../src/components/VoiceAssistantSkills.js';
import { VOICE_MATERIALS } from '../../../src/utils/voiceAssistantAcoustics.js';
import { runVoiceTurn } from '../../../lambda-functions/gemini-proxy/voiceAssistant.mjs';

async function choose(name, args) {
  let nextId = 0;
  let toolSchema;
  const reads = [];
  const result = await runVoiceTurn({message:'开始练习',history:[],today:'2026-12-02',zone:'Asia/Tokyo'}, {
    createConversation: ({ tools }) => {
      toolSchema = tools.find(tool => tool.name === 'open_skill').parameters;
      const steps = [{calls:[{id:'action',name,args}]}, {text:'请查看这次练习。',calls:[]}];
      return {next:async()=>({...steps.shift(),model:'catalog-test'})};
    },
    read: async (op, input) => { reads.push({op, input}); return {revision:4,plans:[]}; }, search: async()=>({sources:[]}), makeId:()=>String(++nextId),
  });
  return {result, toolSchema, reads};
}

describe('assistant exercise routing', () => {
  it('opens each real card from chat and exposes its material to the local recorder', async () => {
    const ids = EXERCISES.map(card => card.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const card of EXERCISES) {
      expect(VOICE_MATERIALS.some(m => m.id === card.materialId)).toBe(true);
      const { result, toolSchema } = await choose('open_skill',{skill:'interactive_practice',cardId:card.id});
      expect(toolSchema.properties.cardId.enum).toEqual(ids);
      expect(result.actions).toMatchObject([{type:'skill',cardId:card.id,skill:'interactive_practice'}]);
    }
    expect(VOICE_MATERIALS.find(m => m.id==='cat').syllables.map(s => s.char)).toEqual(['猫','咪']);
  });
  it('uses the same card IDs when drafting a weekly plan and rejects unknown cards', async () => {
    const items = EXERCISES.map(card => ({exerciseId:card.id,title:card.title}));
    const { result } = await choose('draft_plan',{operation:'create',title:'我的练习',days:[1],items});
    expect(result.actions[0].input.plan.items.map(x=>x.exerciseId)).toEqual(items.map(x=>x.exerciseId));
    const invalid = await choose('open_skill',{skill:'interactive_practice',cardId:'diagnose'});
    expect(invalid.result.actions).toEqual([]);
  });
  it('queries a bounded account history summary for historical analysis', async () => {
    const args = {from:'2026-11-01',to:'2026-12-01',types:['self_practice']};
    const { reads } = await choose('summarize_history',args);
    expect(reads).toEqual([{op:'events.summary',input:{...args,timeZone:'Asia/Tokyo'}}]);
    const invalid = await choose('summarize_history',{...args,from:'2026-12-02'});
    expect(invalid.reads).toEqual([]);
    expect(invalid.result.trace.calls[0].result).toEqual({error:'invalid_date_range'});
  });
  it('keeps the directional scales, breathing and onset protocols explicit', () => {
    const index = Object.fromEntries(EXERCISES.map(card => [card.id,card]));
    for(const [id,direction] of [['scale','both'],['scale-up','up'],['scale-down','down']]) {
      expect(index[id]).toMatchObject({mode:'scale',direction});
    }
    expect(index.breathing.mode).toBe('breathing');
    expect(index.closure.mode).toBe('onset');
  });
});
