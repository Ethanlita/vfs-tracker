import { Buffer } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import { runPracticeFeedback, generatePracticeFeedback } from '../../../lambda-functions/gemini-proxy/practiceFeedback.mjs';

const input = {
    mode: 'practice_feedback', source: 'measured', provider: 'gemini', modelId: 'gemini-4-hydrogen',
    requestId: 'c001faa1-05a0-4110-9454-a4456423f71f', expectedPoints: 4, goal: 'clarity',
    target: 'di4', preference: 'unsure', effort: 'easy', audioConsent: false,
    metrics: { pitchDeltaSt: null, levelDeltaDb: -18 },
};
const commentary = { observation: '模型主观印象。', tryNext: '再轻松地读一遍。', check: '回听两遍目标字。' };
const modelOutput = { provider: 'gemini', model: 'gemini-4-hydrogen', text: JSON.stringify(commentary) };

function services(result = modelOutput) {
    const receipt = { ok: true, limit: 24, used: 4, remaining: 20 };
    return { prepare: vi.fn(), reserve: vi.fn().mockResolvedValue(receipt), commit: vi.fn().mockResolvedValue(receipt),
        release: vi.fn().mockResolvedValue({ ...receipt, used: 0, remaining: 24 }), generate: vi.fn().mockResolvedValue(result) };
}

function wav(dataBytes = 2560) {
    const b = Buffer.alloc(44 + dataBytes);
    b.write('RIFF', 0); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8);
    b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
    b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
    b.write('data', 36); b.writeUInt32LE(dataBytes, 40);
    return b;
}

describe('per-round feedback', () => {
    it('displays the computed signed difference and reserves only a usable reply', async () => {
        const svc = services();
        const { body, status } = await runPracticeFeedback(input, 'self', svc);
        expect(status).toBe(200);
        expect(body.feedback.observation).toContain('A 的录音电平比 B 低 18 dB');
        expect(body.feedback.tryNext).toBe(commentary.tryNext);
        expect(body).toMatchObject({ source: 'measured', quota: { remaining: 20 } });
        expect(svc.generate.mock.calls[0][2]).toBeUndefined();
        expect(svc.commit).toHaveBeenCalledOnce();
    });
    it('keeps the target syllable of the transfer phrase in both prompt and measured feedback', async () => {
        const svc = services();
        const result = await runPracticeFeedback({ ...input, target: 'address-di4' }, 'self', svc);
        expect(result.status).toBe(200);
        expect(result.body.feedback.observation).toContain('圈定的「地」');
        expect(svc.generate.mock.calls[0][0]).toContain('目标字：地');
    });
    it('does not prepare or bill missing evidence, guest requests, or submissions requiring local guidance', async () => {
        for (const [request, owner, status] of [
            [input, null, 401], [{...input, effort: 'pain'}, 's', 422], [{...input, effort: 'high'}, 's', 422],
            [{...input, goal: 'arbitrary text'}, 's', 400], [{...input, requestId: 'bad'}, 's', 400],
            [{...input, metrics: { pitchDeltaSt: null, levelDeltaDb: null }}, 's', 400],
            [{...input, clips: { A: '', B: '' }}, 's', 400],
        ]) {
            const svc = services();
            expect((await runPracticeFeedback(request, owner, svc)).status).toBe(status);
            expect(svc.prepare).not.toHaveBeenCalled();
            expect(svc.reserve).not.toHaveBeenCalled();
        }
    });
    it('accepts consented canonical cropped clips; invalid audio never reaches the provider', async () => {
        const clip = wav().toString('base64');
        const request = { ...input, source: 'listening', audioConsent: true, clips: { A: clip, B: clip } };
        const good = services();
        const { body } = await runPracticeFeedback(request, 's', good);
        expect(body.feedback).toEqual(commentary);
        expect(good.generate.mock.calls[0][2]).toEqual(request.clips);
        expect(JSON.stringify(body)).not.toContain(clip);
        const wrongRate = wav(); wrongRate.writeUInt32LE(44100, 24);
        for (const invalid of [
            { audioConsent: false }, { provider: 'anthropic', modelId: 'claude-haiku' }, { source: 'measured' },
            { clips: { A: clip, B: clip, extra: clip } }, { clips: { A: '!', B: clip } },
            { clips: { A: wrongRate.toString('base64'), B: clip } },
            { clips: { A: wav(96002).toString('base64'), B: clip } },
        ]) {
            const svc = services();
            expect((await runPracticeFeedback({ ...request, ...invalid }, 's', svc)).status).toBe(400);
            expect(svc.generate).not.toHaveBeenCalled();
            expect(svc.reserve).not.toHaveBeenCalled();
        }
    });
    it('releases points on provider mismatch, bad text or conflicting numerical advice', async () => {
        for (const result of [
            { ...modelOutput, model: 'gemini-4-neon' }, { ...modelOutput, text: 'null' },
            { ...modelOutput, text: JSON.stringify({ ...commentary, check: 'A比B高18 dB。' }) },
            { ...modelOutput, text: JSON.stringify({ ...commentary, tryNext: '你的声带没有闭合。' }) },
        ]) {
            const svc = services(result);
            const response = await runPracticeFeedback(input, 's', svc);
            expect(response.body.success).toBe(false);
            expect(response.body.quota.remaining).toBe(24);
            expect(svc.release).toHaveBeenCalledOnce();
            expect(svc.commit).not.toHaveBeenCalled();
        }
    });
    it('sends clips to Gemini only and does not send clips when given only measurements', async () => {
        const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => ({
            modelVersion: 'gemini-4-hydrogen', candidates: [{ finishReason: 'STOP', content: {
                role: 'model', parts: [{ text: JSON.stringify(commentary) }],
            }}],
        }) }));
        const clip = wav().toString('base64');
        const args = { provider: 'gemini', model: 'gemini-4-hydrogen', apiKey: 'test', prompt: 'synthetic', fetchImpl };
        await generatePracticeFeedback(args);
        await generatePracticeFeedback({ ...args, clips: { A: clip, B: clip } });
        const parts = i => JSON.parse(fetchImpl.mock.calls[i][1].body).contents[0].parts;
        expect(parts(0)).toEqual([{ text: 'synthetic' }]);
        expect(parts(1).filter(x => x.inlineData).map(x => x.inlineData)).toEqual([
            { mimeType: 'audio/wav', data: clip }, { mimeType: 'audio/wav', data: clip },
        ]);
        await expect(generatePracticeFeedback({ ...args, provider: 'openai', clips: { A: clip, B: clip } }))
            .rejects.toMatchObject({ code: 'provider_request_rejected' });
        expect(fetchImpl).toHaveBeenCalledTimes(2);
    });
});
