/** A listening trial with two synthetic clips and no transcript, measurements, or answer key in the request. */
import { readFile, writeFile } from 'node:fs/promises';

const model = 'gemini-4-hydrogen';
const key = process.env.GEMINI_API_KEY;
if (!key) throw Error('Google credential unavailable');
const prompt = '你是普通话声音练习的听评伙伴。请听接下来的 A 和 B。练习者想说得自然，句尾的字仍然清楚。就听得到的差异给简短中文反馈。哪个片段的句尾听起来更轻？不能确定就填 unsure。只返回 JSON，包含 quieter (A/B/same/unsure)、heard（听到了什么，能定位则指出哪个词）、tryNext（下一次只试一个具体动作）、check（如何回听验证）。用试验语气。仅评论录音中的听感，不推断身份、性别或发声器官状态。';
const parts = [{ text: prompt }];
for (const name of ['A', 'B']) {
    const wav = await readFile('audio-check/' + name + '.wav');
    if (wav.length > 1024 * 1024) throw Error('Fixture exceeds size limit');
    parts.push({ text: '片段 ' + name }, { inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } });
}
const result = await fetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60000),
    headers: { 'x-goog-api-key': key.trim(), 'content-type': 'application/json' },
    body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig: {
        responseMimeType: 'application/json', maxOutputTokens: 1024, thinkingConfig: { thinkingLevel: 'LOW' },
    } }),
});
if (!result.ok) throw Error('Google HTTP ' + result.status);
const body = await result.json();
const candidate = body.candidates?.[0];
if (candidate?.finishReason !== 'STOP' || !/^gemini-4-hydrogen(?:-[a-z0-9.-]+)?$/.test(body.modelVersion || '')) throw Error('Incomplete or unexpected model result');
const message = candidate.content.parts.filter(p => !p.thought && typeof p.text === 'string').map(p => p.text).join('');
const feedback = JSON.parse(message);
if (!['A', 'B', 'same', 'unsure'].includes(feedback.quieter)) throw Error('Invalid listening response');
for (const k of ['heard', 'tryNext', 'check']) {
    if (typeof feedback[k] !== 'string' || !feedback[k].trim() || feedback[k].length > 800) throw Error('Invalid feedback field');
}
const receipt = { model: body.modelVersion, quieter: feedback.quieter, heard: feedback.heard, tryNext: feedback.tryNext, check: feedback.check };
await writeFile('audio-check/feedback.json', JSON.stringify(receipt, null, 2));
console.log('Listening receipt ' + JSON.stringify(receipt));
