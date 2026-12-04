import { describe, expect, it } from 'vitest';
import { appendChatFiles, attachmentModelIssue, makeAttachmentForm, trustedAttachmentEndpoint } from '../../../src/utils/voiceChatAttachments.js';

const mib = 1024 * 1024;
const audio = (size = 64) => new File([new Uint8Array(size)], 'reading.wav', {type:'audio/wav'});
const textFile = (size) => new File([new Uint8Array(size)], 'notes.md', {type:'text/plain'});

describe('one-turn assistant attachments', () => {
  it('bounds original file bytes, count, aggregate, and declared format independently', () => {
    const two = appendChatFiles([], [audio(8*mib), audio(8*mib)]);
    expect(two.map(row=>row.kind)).toEqual(['audio','audio']);
    expect(()=>appendChatFiles(two, [textFile(1)])).toThrow(/16 MiB/);
    expect(()=>appendChatFiles([], [audio(8*mib+1)])).toThrow(/8 MiB/);
    expect(appendChatFiles([], [textFile(2*mib)])[0].kind).toBe('document');
    expect(()=>appendChatFiles([], [textFile(2*mib+1)])).toThrow(/2 MiB/);
    expect(()=>appendChatFiles([], Array.from({length:4}, ()=>audio()))).toThrow(/3 个/);
    expect(()=>appendChatFiles([], [new File(['test'], 'fake.pdf', {type:'audio/mpeg'})])).toThrow(/格式/);
    expect(()=>appendChatFiles([], [new File(['test'], 'unsafe.svg')])).toThrow(/格式/);
    expect(()=>appendChatFiles([], [textFile(0)])).toThrow(/不能为空/);
  });
  it('honors the model capability and Claude image wire limit without changing the selection', () => {
    const claude = {label:'Haiku', provider:'anthropic', attachmentTypes:['image','document']};
    const gemini = {label:'Gemini', provider:'gemini', attachmentTypes:['audio','image','document']};
    const queue = appendChatFiles([], [audio()]);
    expect(attachmentModelIssue(claude,queue)).toMatch(/Haiku.*录音/);
    expect(attachmentModelIssue(gemini,queue)).toBe('');
    const image = appendChatFiles([], [new File([new Uint8Array(7500001)], 'cap.png', {type:'image/png'})]);
    expect(attachmentModelIssue(claude,image)).toMatch(/编码容量/);
    expect(attachmentModelIssue(gemini,image)).toBe('');
  });
  it('creates a fresh multipart body for the selected turn and leaves ordinary JSON file-free', () => {
    const files=[audio(),textFile(100)], turn={requestId:'request-1',message:'compare'};
    const body=makeAttachmentForm(turn, files);
    expect(JSON.parse(body.get('turn'))).toEqual(turn);
    expect(body.getAll('file').map(file=>file.name)).toEqual(['reading.wav','notes.md']);
    expect(Object.keys(turn).sort()).toEqual(['message','requestId']);
  });
  it('allows AWS regional routed domains and only same-origin loopback for previews', () => {
    const aws='https://bcdfghjklmnpqrst.b7t.lambda-web.us-east-1.on.aws/attachments';
    expect(trustedAttachmentEndpoint(aws)).toBe(aws);
    const local='http://127.0.0.1:3456/attachments';
    expect(trustedAttachmentEndpoint(local,'http://127.0.0.1:3456')).toBe(local);
    for(const value of [local,aws.replace('.on.aws','.on.aws.example.org'),aws+'?forward',aws.replace('https:','http:'),aws.replace('//','//user@')]){
      expect(trustedAttachmentEndpoint(value,'https://vfs-tracker.app')).toBe('');
    }
  });
});
