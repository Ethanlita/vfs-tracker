import { describe, expect, it, vi } from 'vitest';
import { authenticatedPost } from '../../../src/api.js';
import { assistantChat, withAssistantProgress } from '../../../src/utils/voiceAssistantClient.js';

vi.mock('../../../src/api.js', () => ({ authenticatedPost: vi.fn(), getPostIdToken: vi.fn(), requestPracticeCoach: vi.fn() }));

describe('chat timeout feedback', () => {
  it.each(['throws', 'returns'])('offers retry and model change when the API %s a provider timeout', async mode => {
    if (mode === 'throws') {
      authenticatedPost.mockRejectedValueOnce(Object.assign(new Error('provider timeout'), { code: 'provider_timeout' }));
    } else {
      authenticatedPost.mockResolvedValueOnce({ success: false, error: 'provider_timeout' });
    }
    await expect(assistantChat({ message: 'fixture' }, 'fixture-owner')).rejects.toMatchObject({
      code: 'provider_timeout', message: expect.stringMatching(/重试.*切换模型/),
    });
  });
});

describe('resume after a completed summary and a timeout', () => {
  const history = [{role:'user', content:'first'}, {role:'assistant',content:'answer'}, {role:'user',content:'recent'}, {role:'assistant',content:'last answer'}];
  it.each(['provider_timeout', 'assistant_context_count_failed'])('resumes %s with the same request ID and only the uncovered suffix', async code => {
    const checkpoint = {version:1,coveredMessages:2,summary:'remember first answer'};
    authenticatedPost.mockRejectedValueOnce(Object.assign(new Error(),{code,checkpoint}));
    authenticatedPost.mockResolvedValueOnce({success:true,reply:'done',checkpoint});
    const onCheckpoint=vi.fn();
    const payload={message:'next',history,requestId:'stable'};
    const answer=await assistantChat(payload,'owner',{onCheckpoint});
    expect(answer.reply).toBe('done');
    expect(onCheckpoint).toHaveBeenCalledWith(checkpoint);
    expect(authenticatedPost.mock.calls.at(-1)).toEqual(['/gemini-proxy',expect.objectContaining({requestId:'stable',history:history.slice(2),checkpoint}),'owner']);
    expect(history).toHaveLength(4);
  });
  it('will not skip unsummarized messages if a returned checkpoint points beyond the transcript', async () => {
    authenticatedPost.mockRejectedValueOnce(Object.assign(new Error(), {code:'provider_timeout',checkpoint:{version:1,coveredMessages:5,summary:'incorrect'}}));
    const onCheckpoint=vi.fn();
    await expect(assistantChat({message:'next',history},'owner',{onCheckpoint})).rejects.toMatchObject({code:'provider_timeout'});
    expect(onCheckpoint).not.toHaveBeenCalled();
  });
});

describe('live assistant progress', () => {
  it('polls the original owner and request, ignores a failed read and stops on completion', async () => {
    vi.useFakeTimers();
    try {
      let finish;
      const turn=new Promise(resolve=>{finish=resolve;});
      const callback=vi.fn();
      let reads=0;
      const post=vi.fn(async body=>{
        if(body.mode==='voice_assistant')return turn;
        if(++reads===1)throw Error('unavailable');
        return {stages:['analyze','query_events','private argument']};
      });
      const result=withAssistantProgress({mode:'voice_assistant',requestId:'turn-1'},'alice',callback,post);
      const progressId=post.mock.calls[0][0].progressId;
      await vi.advanceTimersByTimeAsync(2600);
      expect(post.mock.calls.filter(([body])=>body.mode==='voice_assistant')).toHaveLength(1);
      expect(post).toHaveBeenCalledWith({mode:'assistant_action',op:'turn.progress',input:{requestId:'turn-1',progressId}},'alice');
      expect(callback.mock.calls).toEqual([[['analyze','query_events']]]);
      finish({reply:'done'});
      await expect(result).resolves.toEqual({reply:'done'});
      const count=post.mock.calls.length;
      await vi.advanceTimersByTimeAsync(3000);
      expect(post).toHaveBeenCalledTimes(count);
    } finally {vi.useRealTimers();}
  });
  it('ignores a delayed poll response once its turn has finished', async () => {
    vi.useFakeTimers();
    try {
      let finishTurn,finishRead;
      const callback=vi.fn();
      const turn=withAssistantProgress({mode:'voice_assistant',requestId:'t'},'alice',callback,
        body=>body.op ? new Promise(resolve=>{finishRead=resolve;}) : new Promise(resolve=>{finishTurn=resolve;}));
      await vi.advanceTimersByTimeAsync(700);
      finishTurn({reply:'done'});
      await turn;
      finishRead({stages:['search_knowledge']});
      await vi.advanceTimersByTimeAsync(3000);
      expect(callback).not.toHaveBeenCalled();
    } finally {vi.useRealTimers();}
  });
});

describe('private attachment transport', () => {
  const endpoint='https://abcd.r1.lambda-web.us-east-1.on.aws/attachments';
  it('uses the owner-checked bearer token for a no-store multipart POST without saving filenames in JSON', async () => {
    const {getPostIdToken}=await import('../../../src/api.js');
    getPostIdToken.mockResolvedValueOnce('test-owner-token');
    const fetcher=vi.fn(async (_url, options) => {
      expect(options).toMatchObject({method:'POST',redirect:'error',credentials:'omit',cache:'no-store',
        headers:{Authorization:'Bearer test-owner-token'}});
      expect(options.body.getAll('file')).toHaveLength(1);
      expect(options.body.get('turn')).not.toContain('private-note.md');
      return new Response(JSON.stringify({success:true,reply:'done'}));
    });
    vi.stubGlobal('fetch',fetcher);
    try{
      const file=new File(['private original'], 'private-note.md', {type:'text/markdown'});
      const response=await assistantChat({message:'compare',requestId:'test-id'}, 'owner', {attachments:[file],attachmentEndpoint:endpoint});
      expect(response.reply).toBe('done');
      expect(getPostIdToken).toHaveBeenCalledWith('/attachments','owner');
      expect(fetcher.mock.calls[0][0]).toBe(endpoint);
    } finally {vi.unstubAllGlobals();}
  });
  it('rejects untrusted upload origins before it requests an ID token', async () => {
    const {getPostIdToken}=await import('../../../src/api.js');
    getPostIdToken.mockClear();
    await expect(assistantChat({message:'read'}, 'owner', {attachments:[new File(['test'],'a.txt')],
      attachmentEndpoint:'https://untrusted.example/attachments'})).rejects.toThrow(/不可用/);
    expect(getPostIdToken).not.toHaveBeenCalled();
  });
});
