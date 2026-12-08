/** Real Anthropic checks on an ephemeral synthetic account, using a fixture plan and generated acoustic measurements. */
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { dispatchVoiceAssistant } from '../lambda-functions/gemini-proxy/voiceAssistantService.mjs';
import { createModelConversation } from '../lambda-functions/gemini-proxy/voiceAssistantModels.mjs';
import { resolvePracticeModel } from '../lambda-functions/gemini-proxy/practiceModels.mjs';

const row = resolvePracticeModel('claude-haiku');
const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) throw new Error('Real Anthropic smoke requires ANTHROPIC_API_KEY');
const owner = 'synthetic-ci-owner';
const token = randomUUID().slice(0, 8);
const title = '普通话练习-' + token;
const plan = {id:'ci-plan', title, items:[{id:'ci-item', exerciseId:'anchor-ab',title:'锚定练习'}]};
const log = [];
let steps = 0;
const run = {
  settings: async () => ({disabledModels:[],modelMultipliers:{},dailyPoints:24}),
  config: async selected => {assert.equal(selected.provider,'anthropic');return {model:selected.modelId,apiKey};},
  reserve: async input => {
    assert.equal(input.userId,owner); assert.equal(input.cost,row.multiplier);
    log.push('hold'); return {ok:true,reservationToken:'fixture'};
  },
  commit: async input => {
    assert.equal(input.userId,owner); assert.equal(input.reservationToken,'fixture'); log.push('charge');
    return {ok:true,limit:24,remaining:24-row.multiplier,used:row.multiplier,nextResetAt:null};
  },
  release: async () => {log.push('release');return {ok:true};},
  makeId: randomUUID,
  model: args => {
    const conversation = createModelConversation(args);
    return { next(results) {
      assert.ok(++steps <= 3, 'Maximum three real provider calls per synthetic turn');
      return conversation.next(results);
    }};
  },
  store: async (subject,op) => {
    assert.equal(subject, owner);
    if(op!=='state.get') throw new Error('Only fixture plan state is available');
    log.push('state.get');
    return {revision:1,plans:[plan],session:{id:'ci-session',planId:plan.id,items:plan.items,completedItemIds:[],activeItemId:'ci-item'}};
  },
  vault: async () => {throw new Error('Feedback was not requested');},
  search: async () => ({retrieval:'local_keyword',sources:[]}),
};
const result = await dispatchVoiceAssistant({mode:'voice_assistant',requestId:randomUUID(),modelId:row.id,expectedPoints:row.multiplier,
  message:'查一下我正在练的计划全名。请先读取我的计划状态，找到本次会话关联的计划，再原样回答它的完整标题（包括最后的编号）。',
  timeZone:'Asia/Shanghai'}, owner, null, run);
if(result.status!==200) throw new Error('Assistant request failed: '+result.status+' '+result.body.error);
assert.ok(result.body.reply.includes(title), 'The complete title must come from the tool result, not a prompt template');
assert.ok(result.body.toolActivity.some(a=>a.name==='get_practice_state'));
assert.equal(result.body.provider,'anthropic');assert.equal(result.body.modelId,row.id);
assert.equal(log[0],'hold');assert.equal(log.at(-1),'charge');assert.ok(log.includes('state.get'));assert.ok(!log.includes('release'));
assert.equal(result.body.quota.used,row.multiplier);
console.log(JSON.stringify({provider:result.body.provider,model:result.body.model,providerCalls:steps,tools:result.body.toolActivity.map(t=>t.name),
  randomizedPlanTitleMatched:true,syntheticLedger:'settled once',realUserData:false}));

// Vary which word is longer so reviewers can check the exercise against this take.
const longWord = randomInt(2);
let onsetMs = 120;
const syllables = ['猫', '咪'].map((char, index) => {
  const startMs = onsetMs;
  const endMs = startMs + (index === longWord ? 520 : 120);
  onsetMs = endMs + 50;
  return {char, startSec:startMs / 1000, endSec:endMs / 1000, rmsDbfs:-23, medianF0Hz:205, voicedCoverage:0.9};
});
steps = 0;
const coaching = await dispatchVoiceAssistant({
  mode:'voice_assistant', requestId:randomUUID(), modelId:row.id, expectedPoints:row.multiplier,
  message:'我想让「猫咪」两个字的节奏更匀。请用这遍的测量点评我的嗓音，给我一个现在能试的小练习，告诉我回听哪里。',
  observations:{materialId:'cat', algorithmVersion:'synthetic-rhythm-v1', focus:'rhythm',
    current:{alignmentStatus:'manual', durationSec:1, syllables}},
}, owner, null, run);
assert.equal(coaching.status, 200, 'First-take coaching must complete in the normal assistant service');
assert.equal(coaching.body.provider, 'anthropic');
const reply = coaching.body.reply;
assert.match(reply, /猫/);
assert.match(reply, /咪/);
assert.match(reply, /长|短|拖|匀|拍|快|慢/u);
assert.match(reply, /练|试|读|念|拍|说/u);
assert.match(reply, /听|回放/u);
console.log(JSON.stringify({check:'first-take-coaching', syntheticLongWord:syllables[longWord].char,
  providerCalls:steps, reply, realUserData:false}));
