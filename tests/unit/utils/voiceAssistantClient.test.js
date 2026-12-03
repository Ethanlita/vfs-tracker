import { describe, expect, it, vi } from 'vitest';
import { authenticatedPost } from '../../../src/api.js';
import { assistantChat } from '../../../src/utils/voiceAssistantClient.js';

vi.mock('../../../src/api.js', () => ({ authenticatedPost: vi.fn(), requestPracticeCoach: vi.fn() }));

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
