/** Live contract check with synthetic rounds only. The workflow supplies one provider credential per step. */
import { runCoach } from '../lambda-functions/gemini-proxy/practiceCoach.mjs';
import { generateAnthropicCoach, resolveAnthropicConfig } from '../lambda-functions/gemini-proxy/anthropicCoach.mjs';

const provider = process.argv[2];
if (!['anthropic', 'gemini'].includes(provider)) throw new Error('Choose anthropic or gemini.');

async function makeGenerator() {
    if (provider === 'anthropic') {
        const config = await resolveAnthropicConfig(process.env);
        return async prompt => ({ ...await generateAnthropicCoach({ ...config, prompt }), provider });
    }
    const { generateGemini } = await import('../lambda-functions/gemini-proxy/practiceCoachService.mjs');
    const config = { apiKey: process.env.GEMINI_API_KEY, model: 'gemini-flash-latest' };
    if (!config.apiKey) throw new Error('provider_unconfigured');
    return prompt => generateGemini(config, prompt);
}

const rounds = [
    {
        name: 'stuck-after-humming',
        trigger: 'stuck',
        summary: { currentCardId: 'word-contrast', completedRounds: 1, quality: 'ok', effort: 'easy',
            preference: 'unsure', goalFit: 'same', intent: 'switch' },
        eligibleChoices: [{ action: 'switch', cardId: 'phrase-focus' }, { action: 'redo', cardId: 'word-contrast' }],
    },
    {
        name: 'preferred-take-comfortable',
        trigger: 'round-complete',
        summary: { currentCardId: 'anchor-ab', completedRounds: 1, quality: 'ok', effort: 'easy',
            preference: 'B', goalFit: 'closer', intent: 'continue',
            evidence: { targetId: 'di4', clips: ['A', 'B'], pitchDirection: 'similar', deltaSt: 0 } },
        eligibleChoices: [{ action: 'redo', cardId: 'anchor-ab' }, { action: 'transfer', cardId: 'transfer-read' }],
    },
];

const generate = await makeGenerator();
for (const { name, ...round } of rounds) {
    const result = await runCoach({ mode: 'practice_coach', provider, ...round }, 'synthetic-check', {
        reserve: async () => true, generate,
    });
    if (result.status !== 200 || !result.body.success || result.body.provider !== provider) {
        console.error('Synthetic round failed:', name, result.status, result.body.error);
        process.exitCode = 1;
        break;
    }
    const { model, decision } = result.body;
    console.log('Verified coach decision:', name, provider, model, decision.action, decision.cardId);
}
