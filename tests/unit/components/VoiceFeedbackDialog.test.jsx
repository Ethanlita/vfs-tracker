import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import VoiceFeedbackDialog from '../../../src/components/VoiceFeedbackDialog.jsx';
import { submitAssistantFeedback } from '../../../src/utils/assistantFeedbackClient.js';

vi.mock('../../../src/utils/assistantFeedbackClient.js', () => ({ submitAssistantFeedback: vi.fn() }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });
const reply = { id: 'reply-a', role: 'assistant', content: '先听听这个字的两次录音。' };
const nextReply = { id: 'reply-b', role: 'assistant', content: '这句比刚才轻松吗？' };
const props = {
  threadId: 'thread-a', sessionId: 'thread-a', reply,
  makeSnapshot: () => ({ conversation: [reply] }), request: vi.fn(), onClose: vi.fn()
};

async function preview() {
  fireEvent.click(screen.getByRole('radio', { name: '太好了' }));
  fireEvent.click(screen.getByRole('button', { name: '预览提交内容' }));
}

it('ties an explicitly confirmed submission to the highlighted reply and its thread', async () => {
  submitAssistantFeedback.mockResolvedValue({ feedbackId: 'receipt-a' });
  render(<VoiceFeedbackDialog {...props} />);
  expect(screen.getByRole('dialog', { name: '反馈这条回复' })).toBeInTheDocument();
  expect(screen.getByText(reply.content)).toBeVisible();
  expect(screen.getByRole('button', { name: '关闭反馈窗口' })).toHaveFocus();
  await preview();
  const confirm = await screen.findByRole('button', { name: '确认提交反馈' });
  expect(confirm).toBeDisabled();
  expect(submitAssistantFeedback).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('checkbox', { name: /我同意提交/ }));
  fireEvent.click(confirm);
  await screen.findByText(/receipt-a/);
  expect(submitAssistantFeedback.mock.calls[0][1]).toMatchObject({
    sessionId: 'thread-a', rating: 5, recordings: [], consent: { context: true, audio: false },
    context: { conversation: [reply], ratingScale: 'three-choice-v1', feedbackTarget: { threadId: 'thread-a', replyId: 'reply-a' } }
  });
});

it('rejects a snapshot containing later turns before offering to submit', async () => {
  render(<VoiceFeedbackDialog {...props} makeSnapshot={() => ({ conversation: [reply, nextReply] })} />);
  await preview();
  await screen.findByText(/未找到这条回复的上下文/);
  expect(screen.queryByRole('button', { name: '确认提交反馈' })).not.toBeInTheDocument();
  expect(submitAssistantFeedback).not.toHaveBeenCalled();
});

it('previews only the clicked practice card even when reply attachments exist', async () => {
  const cardSnapshot = {
    feedbackTarget:{kind:'practice-card', threadId:'thread-a', itemId:'card-1'},
    practiceCard:{title:'一句话嗓音分析',step:1,attemptCount:2,markedWords:0,message:'正在校准字界。'},
  };
  const makeSnapshot = vi.fn(() => ({conversation:[reply]}));
  render(<VoiceFeedbackDialog {...props} reply={null} cardSnapshot={cardSnapshot} makeSnapshot={makeSnapshot}
    attempts={[{id:'other-clip',blob:new Blob(['private'])}]} />);
  expect(screen.getByText('已录 2 遍 · 已标记 0 个字')).toBeVisible();
  expect(screen.queryByRole('checkbox', {name:/附上/})).not.toBeInTheDocument();
  await preview();
  const confirm = await screen.findByRole('button', {name:'确认提交反馈'});
  expect(confirm).toBeDisabled();
  expect(document.querySelector('pre').textContent).toContain('正在校准字界');
  expect(makeSnapshot).not.toHaveBeenCalled();
});

it('opens feedback history directly without an active reply and allows withdrawal after confirmation', async () => {
  const request = vi.fn(async op => op === 'feedback.list'
    ? { items: [{ feedbackId: 'submitted-a', status: 'submitted', rating: 4, text: '试过了', teamReply: { text: '我们会检查这个字的边界。' } }] } : {});
  render(<VoiceFeedbackDialog request={request} onClose={props.onClose} />);
  expect(screen.getByRole('dialog', { name: '我的反馈' })).toBeVisible();
  expect(screen.queryByRole('radio')).not.toBeInTheDocument();
  await screen.findByText('submitted-a');
  expect(screen.getByText('我们会检查这个字的边界。')).toBeVisible();
  expect(screen.getByText(/4 \/ 5/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '撤回这条反馈' }));
  expect(request).not.toHaveBeenCalledWith('feedback.delete', expect.anything());
  fireEvent.click(screen.getByRole('button', { name: '确认撤回' }));
  await waitFor(() => expect(screen.queryByText('submitted-a')).not.toBeInTheDocument());
  expect(request).toHaveBeenCalledWith('feedback.delete', { feedbackId: 'submitted-a' });
});
