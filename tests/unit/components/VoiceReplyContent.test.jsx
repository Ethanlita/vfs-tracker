import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VoiceReplyContent, VoiceReplyActions } from '../../../src/components/VoiceReplyContent.jsx';

const report = [
  '## 最近两份报告', '',
  '| 项目 | 报告 A | 报告 B |', '| :--- | ---: | ---: |',
  '| 自发语句基频中位数 | 215 Hz | 285 Hz |', '| 持续发声 MPT | 3.73 秒 | 7.75 秒 |', '',
  '> 相同材料才方便比较。', '', '1. **回听**同一句。', '2. 再看 `MPT`。', '',
  '```text', 'reading    215 Hz', '```',
].join('\n');

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('练声助手回复', () => {
  it('将报告对比渲染为可从键盘进入的表格，保留标题、列表与代码段', () => {
    render(<VoiceReplyContent content={report} />);
    expect(screen.getByRole('heading', { level:2, name:'最近两份报告' })).toBeVisible();
    const region = screen.getByRole('region', { name:'回复表格' });
    expect(region).toHaveAttribute('tabindex', '0');
    const table = within(region).getByRole('table');
    const headers = within(table).getAllByRole('columnheader');
    expect(headers.map(cell => cell.textContent)).toEqual(['项目', '报告 A', '报告 B']);
    for (const header of headers) expect(header).toHaveAttribute('scope', 'col');
    const row = within(table).getAllByRole('row')[1];
    expect(within(row).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['自发语句基频中位数', '215 Hz', '285 Hz']);
    expect(screen.getByRole('list').tagName).toBe('OL');
    expect(screen.getByText('回听').tagName).toBe('STRONG');
    expect(screen.getByText('reading 215 Hz').closest('pre')).toHaveTextContent('reading 215 Hz');
  });

  it('安全显示链接，不加载模型生成的远程图片或 HTML 元素', () => {
    const content = '[原文](https://example.org/articles) [站内](/docs) [无效](javascript:example)\n\n![图](https://example.org/private.png)\n\n<iframe src="https://example.org/frame"></iframe>';
    const { container } = render(<VoiceReplyContent content={content} />);
    expect(screen.getByRole('link', { name:'原文' })).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByRole('link', { name:'站内' })).not.toHaveAttribute('target');
    expect(screen.queryByRole('link', { name:'无效' })).not.toBeInTheDocument();
    expect(screen.getByText(/无效/)).toBeInTheDocument();
    expect(container.querySelector('img, iframe')).toBeNull();
  });

  it('复制完整 Markdown 原文并保留当轮反馈及可用的回滚操作', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard:{ writeText } });
    const onFeedback = vi.fn(), onRollback = vi.fn();
    render(<VoiceReplyActions content={report} onFeedback={onFeedback} onRollback={onRollback} />);
    fireEvent.click(screen.getByRole('button', { name:'复制这条回复' }));
    expect(await screen.findByText('已复制')).toBeVisible();
    expect(writeText).toHaveBeenCalledWith(report);
    fireEvent.click(screen.getByRole('button', { name:'反馈这条回复' }));
    fireEvent.click(screen.getByRole('button', { name:'回滚上一轮' }));
    expect(onFeedback).toHaveBeenCalledTimes(1);
    expect(onRollback).toHaveBeenCalledTimes(1);
  });

  it('剪贴板拒绝权限时提供已选中的原文；压缩边界说明关联到不可用的回滚按钮', async () => {
    vi.stubGlobal('navigator', { clipboard:{ writeText:vi.fn().mockRejectedValue(Error('denied')) } });
    render(<VoiceReplyActions content={report} onFeedback={vi.fn()} rollbackReason="这一轮已整理进摘要。" />);
    const rollback = screen.getByRole('button', { name:'回滚上一轮' });
    expect(rollback).toBeDisabled();
    expect(rollback).toHaveAccessibleDescription('这一轮已整理进摘要。');
    fireEvent.click(screen.getByRole('button', { name:'复制这条回复' }));
    const input = await screen.findByRole('textbox', { name:'可复制的回复原文' });
    expect(input).toHaveValue(report);
    await waitFor(() => expect(input).toHaveFocus());
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(report.length);
    fireEvent.click(screen.getByRole('button', { name:'收起原文' }));
    expect(screen.getByRole('button', { name:'复制这条回复' })).toHaveFocus();
  });
});
