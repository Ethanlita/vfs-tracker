// @vitest-environment node
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { resolvePracticeModel, getPracticeModelCatalog } from '../../../lambda-functions/gemini-proxy/practiceModels.mjs';
import { validateAssistantAttachments } from '../../../lambda-functions/gemini-proxy/assistantAttachments.mjs';
import { createModelConversation } from '../../../lambda-functions/gemini-proxy/voiceAssistantModels.mjs';

const MiB = 1024 ** 2;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP436EEAAQzAaqPLuUyAAAAAElFTkSuQmCC', 'base64');
const jpg = Buffer.from('/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAQABAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A+gKKKK/zjP8ARA//2Q==', 'base64');
const webp = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v89', 'base64');
function wave(samplesBytes = 320) {
  const b = Buffer.alloc(44 + samplesBytes);
  b.write('RIFF'); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(b.length - 44, 40);
  return b;
}
function document() {
  const header = '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n';
  return Buffer.from(header + 'xref\n0 2\n0000000000 65535 f \n0000000009 00000 n \n' +
    'trailer\n<< /Root 1 0 R /Size 2 >>\nstartxref\n' + header.length + '\n%%EOF\n');
}
function mpeg() {
  const frame = Buffer.alloc(417); frame.writeUInt32BE(0xfffb9064);
  return Buffer.concat([frame, frame]);
}
const file = (name, bytes, mimeType = '') => ({ name, bytes, mimeType });
const haiku = resolvePracticeModel('claude-haiku');
const gemini = resolvePracticeModel('gemini-4-hydrogen');
const gpt = resolvePracticeModel('gpt-6-luna');
function check(items, model = gemini) { return validateAssistantAttachments(items, model); }

describe('one-turn attachment validation', () => {
  it('advertises audio only on the two verified Gemini models', () => {
    const catalog = getPracticeModelCatalog({gemini:true, anthropic:true, openai:true});
    assert.equal(catalog.models.length, 8);
    assert.deepEqual(catalog.models.filter(m => m.attachmentTypes.includes('audio')).map(m => m.id),
      ['gemini-4-hydrogen', 'gemini-4-neon']);
    for (const model of catalog.models) assert.ok(model.attachmentTypes.includes('document') && model.attachmentTypes.includes('image'));
  });
  it('checks containers and normalizes only the declared aliases that match the file', () => {
    const cases = [
      ['a.png',png,'image/png'], ['a.JPEG',jpg,'image/jpeg'], ['a.webp',webp,'image/webp'],
      ['a.pdf',document(),'application/pdf'], ['a.wav',wave(),'audio/wav'], ['a.mp3',mpeg(),'audio/mpeg'],
    ];
    for (const [name, bytes, expected] of cases) {
      assert.equal(check([file(name, bytes, 'application/octet-stream')])[0].mimeType, expected);
      assert.throws(() => check([file(name, bytes.subarray(0, bytes.length - 8))]), {code:'assistant_attachment_invalid'});
    }
    assert.equal(check([file('录音.wav', wave(), 'audio/x-wav')])[0].mimeType, 'audio/wav');
    assert.equal(check([file('记录.md', Buffer.from('练声\n结果'), 'text/plain')])[0].text, '练声\n结果');
  });
  it('rejects renamed binary files, mismatched types, unsafe names and unsupported models before inference', () => {
    for (const f of [file('photo.png',document()),file('scan.pdf',png),file('log.txt',png),
      file('bad.txt',Buffer.from([255])),file('a/b.jpg',jpg),file('bad\u0000.wav',wave())])
      assert.throws(() => check([f]), {code:'assistant_attachment_invalid'});
    for (const f of [file('scan.txt', Buffer.from('text'), 'application/pdf'),file('a.svg', png),file('a.constructor',png)])
      assert.throws(() => check([f]), {code:'assistant_attachment_type'});
    for (const m of [haiku,gpt]) assert.throws(() => check([file('clip.mp3',mpeg())], m), {code:'assistant_attachment_model'});
  });
  it('enforces raw document and media limits, count and the encoded Claude image limit', () => {
    assert.equal(check([file('a.txt',Buffer.alloc(2 * MiB, 65))])[0].text.length, 2 * MiB);
    for (const items of [[file('a.txt',Buffer.alloc(2 * MiB + 1))],[file('a.wav',Buffer.alloc(8 * MiB + 1))],
      Array.from({length:4},()=>file('a.png',png))]) assert.throws(() => check(items), {code:'assistant_attachment_limit'});
    assert.throws(() => check([file('a.jpg',Buffer.alloc(7_500_001))], haiku), {code:'assistant_attachment_provider_limit'});
    const large = Buffer.from(png); large.writeUInt32BE(100000,16);
    assert.throws(() => check([file('a.png',large)]), {code:'assistant_attachment_limit'});
  });
});

function response(provider, model, toolCall = false) {
  if (provider === 'openai') return {model,status:'completed',output:toolCall ?
    [{type:'function_call',name:'inspect',call_id:'call-1',arguments:'{}'}] :
    [{role:'assistant',type:'message',content:[{type:'output_text',text:'ok'}]}]};
  if (provider === 'anthropic') return {model,role:'assistant',stop_reason:toolCall?'tool_use':'end_turn',
    content:toolCall?[{type:'tool_use',id:'call-1',name:'inspect',input:{}}]:[{type:'text',text:'ok'}]};
  return {modelVersion:model,candidates:[{finishReason:'STOP',content:{role:'model',parts:toolCall ?
    [{functionCall:{id:'call-1',name:'inspect',args:{}}}]:[{text:'ok'}]}}]};
}
function conversation(selected, items, config = {}) {
  const requests = [];
  let rounds = 0;
  const args = {provider:selected.provider, model:selected.modelId, apiKey:'test', system:'system',
    history:[{role:'user',content:'earlier text'}], message:'latest', tools:[], attachments:check(items,selected),
    fetchImpl:async (url, req) => {
      const payload = JSON.parse(req.body); requests.push({url,payload});
      if (/input_tokens|count_tokens|countTokens/.test(url)) return {ok:!config.failCount,
        json:async()=>({input_tokens:config.tokens || 44,totalTokens:config.tokens || 44})};
      return {ok:true,json:async()=>response(selected.provider,selected.modelId,rounds++ === 0)};
    }};
  return {requests, adapter:createModelConversation(args)};
}

describe('native inline attachment model requests', () => {
  it('sends current media to only the selected provider for counting and inference, and recounts each tool round', async () => {
    for (const selected of [haiku,gemini,gpt]) {
      const items = [file('a.png',png), file('ref.pdf',document()), file('brief.md', Buffer.from('透明的文字'))];
      const {adapter,requests} = conversation(selected,items);
      assert.deepEqual(await adapter.measure(), {tokens:44,method:'provider'});
      assert.equal((await adapter.next()).calls[0].name,'inspect');
      assert.equal((await adapter.next([{id:'call-1',name:'inspect',value:{ok:true}}])).text,'ok');
      assert.equal(requests.length,4);
      for (const {url,payload} of requests) {
        assert.equal(new URL(url).hostname, {anthropic:'api.anthropic.com', openai:'api.openai.com',
          gemini:'generativelanguage.googleapis.com'}[selected.provider]);
        const body = payload.generateContentRequest || payload;
        const messages = body.input || body.messages || body.contents;
        assert.ok(JSON.stringify(messages[0]).includes('earlier text'));
        assert.ok(!JSON.stringify(messages[0]).includes('base64'));
        const parts = messages[1].content || messages[1].parts;
        assert.ok(parts.some(p=>p.text === '透明的文字'));
        if (selected === gemini) {
          assert.deepEqual(parts.filter(p=>p.inlineData).map(p=>p.inlineData.mimeType), ['image/png','application/pdf']);
          assert.equal(parts.find(p=>p.inlineData).inlineData.data,png.toString('base64'));
        } else if (selected === haiku) {
          assert.deepEqual(parts.filter(p=>p.source).map(p=>p.type), ['image','document']);
          assert.equal(parts.find(p=>p.source).source.data,png.toString('base64'));
        } else {
          assert.equal(parts.find(p=>p.type==='input_file').filename,'ref.pdf');
          assert.equal(parts.find(p=>p.type==='input_image').image_url,'data:image/png;base64,'+png.toString('base64'));
          if (!url.endsWith('/input_tokens')) assert.equal(body.store,false);
        }
      }
    }
  });
  it('handles native audio exactly as audio and refuses inference if token counting fails or exceeds budget', async () => {
    const items = [file('voice.wav',wave())];
    const {adapter,requests}=conversation(gemini,items);
    await adapter.next();
    assert.ok(requests[1].payload.contents[1].parts.some(p=>p.inlineData?.mimeType==='audio/wav'));
    for (const config of [{failCount:true}, {tokens:200001}]) {
      const c=conversation(gemini,items,config);
      await assert.rejects(c.adapter.next(), {code:config.failCount?'assistant_context_count_failed':'assistant_context_limit'});
      assert.equal(c.requests.length,1);
    }
  });
  it('keeps text-only short requests on the existing local count path', async () => {
    const {adapter,requests} = conversation(haiku,[]);
    assert.equal((await adapter.measure()).method,'utf8_bound');
    assert.equal(requests.length,0);
    await adapter.next(); assert.equal(requests.length,1);
    assert.equal(requests[0].payload.messages[1].content,'latest');
  });
  it('checks the combined raw size and the encoded request size before sending audio to Google', async () => {
    const audio = file('ten.wav', wave(8 * MiB - 44));
    assert.throws(() => check([audio, audio, file('label.txt', Buffer.from('a'))]), {code:'assistant_attachment_limit'});
    const {adapter,requests} = conversation(gemini,[audio,audio]);
    await assert.rejects(adapter.next(), {code:'assistant_attachment_provider_limit'});
    assert.equal(requests.length,0);
  });
});
