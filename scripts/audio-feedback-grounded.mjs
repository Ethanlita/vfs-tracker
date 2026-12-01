/** A listening trial with two synthetic clips and no transcript, measurements, or answer key in the request. */
import { readFile, writeFile } from 'node:fs/promises';

const model = 'gemini-4-hydrogen';
const key = process.env.GEMINI_API_KEY;
if (!key) throw Error('Google credential unavailable');
const stats = JSON.parse(await readFile('audio-check/measurements.json', 'utf8'));
const parts = [{ text: '这是同一段普通话的两次练习对照。你收到的是已核对的测量，不含音频。以下 A 减 B 是相对电平差，绝对值不能作声压级解释。目标是自然说话、让听者听清尾字。用口语写给练习者，说明哪遍收得更轻，给一个可选尝试和一个具体回听办法。不能推断实际可懂度、音长、气息或生理原因。用户的音色偏好未知。只返回中文 JSON 对象，四个字段 quieter(A/B/same/unsure)、heard(一句可核对的观察)、tryNext(一个动作)、check(如何自评)。测量：' + JSON.stringify(stats) }];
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
console.log('Grounded receipt ' + JSON.stringify(receipt));
if (receipt.quieter !== (stats.a_minus_b_tail_rms_db < 0 ? 'A' : 'B')) throw Error('Feedback contradicts measured direction');
