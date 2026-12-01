/** Live contract check with synthetic rounds only. The workflow supplies one provider credential per step. */
import { runCoach } from '../lambda-functions/gemini-proxy/practiceCoach.mjs';
import { resolvePracticeModel } from '../lambda-functions/gemini-proxy/practiceModels.mjs';
import { generateOpenAICoach } from '../lambda-functions/gemini-proxy/openAICoach.mjs';
import { generateAnthropicCoach, resolveAnthropicConfig } from '../lambda-functions/gemini-proxy/anthropicCoach.mjs';

const provider = process.argv[2];
const selected = resolvePracticeModel({ anthropic: 'claude-haiku', gemini: 'gemini-4-hydrogen', openai: 'gpt-6-luna' }[provider]);
if (!selected) throw new Error('Choose anthropic, gemini or openai.');

async function makeGenerator() {
    if (provider === 'anthropic') {
        const config = await resolveAnthropicConfig({ ...process.env, ANTHROPIC_MODEL: selected.modelId });
        return async prompt => ({ ...await generateAnthropicCoach({ ...config, prompt }), provider });
    }
    if (provider === 'openai') {
        return async prompt => ({ ...await generateOpenAICoach({
            apiKey: process.env.OPENAI_API_KEY, model: selected.modelId, prompt,
        }), provider });
    }
    const { generateGemini } = await import('../lambda-functions/gemini-proxy/practiceCoachService.mjs');
    const config = { apiKey: process.env.GEMINI_API_KEY, model: selected.modelId };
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
for (const { name, ...round } of (provider === 'anthropic' ? rounds : rounds.slice(0, 1))) {
    const result = await runCoach({ mode: 'practice_coach', provider, modelId: selected.id, ...round }, 'synthetic-check', {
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
