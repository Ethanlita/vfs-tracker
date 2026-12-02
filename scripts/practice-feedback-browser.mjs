/** Browser check of the shipped offline page or a real loopback feedback request using only synthetic audio. */
import { chromium, expect } from '@playwright/test';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { startPracticePreview } from './practice-claude.mjs';

const offlineFile = process.argv[2];
const server = offlineFile ? null : await startPracticePreview({ apiKey: '', geminiModel: 'gemini-4-hydrogen' });
let browser;
try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
        !/KEY|TOKEN|PASSWORD|SECRET/i.test(k)));
    browser = await chromium.launch({ env });
    const page = await browser.newPage();
    const external = [];
    page.on('request', req => {
        const url = new URL(req.url());
        if (['http:', 'https:'].includes(url.protocol) && (!server || url.origin !== server.origin)) external.push(url.origin);
    });
    await page.goto(offlineFile ? pathToFileURL(resolve(offlineFile)).href : server.origin);
    const lab = offlineFile ? page : page.frameLocator('#studio');
    await lab.getByRole('button', { name: '点评这一遍', exact: true }).click();
    await lab.getByRole('button', { name: '试听普通话示例', exact: true }).click();
    if (offlineFile) {
        await lab.getByRole('button', { name: '查看已保存的示例点评', exact: true }).click();
        await expect(lab.getByTestId('feedback-observation')).toBeVisible();
        console.log('Verified the downloadable offline feedback example.');
    } else {
        const select = lab.getByLabel('在线教练模型').last();
        await select.selectOption('gemini-4-hydrogen');
        for (const source of ['measured', 'listening']) {
            if (source === 'listening') {
                await lab.getByLabel('点评依据').selectOption('listening');
                await lab.getByLabel('同意仅发送这两个已确认片段给 Gemini').check();
            }
            const responsePromise = page.waitForResponse(
                r => r.url() === server.origin + '/feedback' && r.request().method() === 'POST', { timeout: 65000 });
            const action = source === 'measured' ? /同意发送测量摘要/ : /同意发送 A\/B 圈定片段/;
            await lab.getByRole('button', { name: action }).click();
            const response = await responsePromise;
            const result = await response.json();
            if (!response.ok() || result.source !== source || result.provider !== 'gemini' || !result.feedback?.observation) {
                throw new Error('Failed ' + source + ' feedback: HTTP ' + response.status() + ', ' + (result.error ?? 'invalid response'));
            }
            await expect(lab.getByTestId('feedback-observation')).toContainText(result.feedback.observation);
            console.log('Browser received and displayed feedback:', source, result.model);
        }
    }
    if (external.length) throw new Error('Browser made a non-local network request.');
} finally {
    await browser?.close();
    await server?.close();
}
