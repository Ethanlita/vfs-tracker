import { describe, expect, it, vi } from 'vitest';
import { CoachProviderError } from '../../../lambda-functions/gemini-proxy/anthropicCoach.mjs';
import { getPracticeProviderAvailability } from '../../../lambda-functions/gemini-proxy/practiceCoachService.mjs';
import { practiceCoachCatalogResponse } from '../../../lambda-functions/gemini-proxy/practiceCoachCatalogService.mjs';

const menu = { mode: 'practice_coach_catalog' };
const account = { ok: true, status: 200, limit: 10, used: 4, remaining: 6, nextResetAt: '2026-12-02T08:00:00.000Z' };

function mocks() {
    return {
        readSettings: vi.fn().mockResolvedValue({ dailyPoints: 24, disabledModels: ['claude-haiku'], modelMultipliers: { 'claude-sonnet': 3 } }),
        availability: vi.fn().mockResolvedValue({ anthropic: true, gemini: false, openai: true }),
        readQuota: vi.fn().mockResolvedValue({ ...account, reservationToken: 'internal' }),
    };
}

describe('authenticated practice model menu', () => {
    it('publishes the configured attachment endpoint in the signed-in catalog', async () => {
        vi.stubEnv('ASSISTANT_ATTACHMENT_ENDPOINT', 'https://uploads.example.net/attachments');
        try {
            const { body } = await practiceCoachCatalogResponse(menu, 'test-user', null, mocks());
            expect(body.attachmentEndpoint).toBe('https://uploads.example.net/attachments');
            const guest = await practiceCoachCatalogResponse(menu, null, null, mocks());
            expect(guest.body).not.toHaveProperty('attachmentEndpoint');
        } finally { vi.unstubAllEnvs(); }
    });
    it('uses admin prices, disables specific models and respects personal quota', async () => {
        const svc = mocks();
        const { status, body } = await practiceCoachCatalogResponse(menu, 'test-user', null, svc);
        expect(status).toBe(200);
        expect(body.models.find(m => m.id === 'claude-haiku')).toMatchObject({ available: false, reason: 'model_disabled' });
        expect(body.models.find(m => m.id === 'claude-sonnet')).toMatchObject({ available: true, multiplier: 3 });
        expect(body.models.find(m => m.id === 'gemini-4-neon')).toMatchObject({ available: false, reason: 'provider_unconfigured' });
        expect(body.models.find(m => m.id === body.defaultModelId)?.available).toBe(true);
        expect(body.quota).toEqual({ limit: 10, used: 4, remaining: 6, nextResetAt: account.nextResetAt });
        expect(svc.readQuota).toHaveBeenCalledWith({ userId: 'test-user' }, { limit: 24 });
    });
    it.each([
        [new CoachProviderError('provider_unconfigured'), 'provider_unconfigured'],
        [new CoachProviderError('provider_access_denied'), 'provider_access_denied'],
        [new Error('internal parameter diagnostic'), 'provider_unavailable'],
    ])('keeps each provider independent and redacts configuration failures', async (failure, expected) => {
        const svc = mocks();
        svc.availability.mockImplementation(() => getPracticeProviderAvailability(async selected => {
            if (selected.provider === 'anthropic') throw failure;
            return { apiKey: 'private-test-marker', model: selected.id };
        }));
        const { body } = await practiceCoachCatalogResponse(menu, 'test-user', null, svc);
        expect(body.models.find(m => m.id === 'claude-opus')).toMatchObject({ available: false, reason: expected });
        expect(body.models.find(m => m.id === 'claude-haiku').reason).toBe('model_disabled');
        expect(body.models.find(m => m.id === 'gpt-6.2-sol')).toMatchObject({ available: true, reason: null });
        expect(JSON.stringify(body)).not.toMatch(/private-test-marker|internal parameter diagnostic/);
    });
    it('rejects guest, account override supplied by a caller, and missing account', async () => {
        const svc = mocks();
        expect((await practiceCoachCatalogResponse(menu, null, null, svc)).status).toBe(401);
        expect((await practiceCoachCatalogResponse({ ...menu, userId: 'other' }, 'self', null, svc)).status).toBe(400);
        expect(svc.readSettings).not.toHaveBeenCalled();
        svc.readQuota.mockResolvedValue({ ok: false, status: 403, reason: 'coach_account_unavailable' });
        expect((await practiceCoachCatalogResponse(menu, 'missing', null, svc)).status).toBe(403);
    });
    it('returns an explicit error on configuration failure', async () => {
        const svc = mocks();
        svc.readSettings.mockRejectedValue(new Error('private diagnostic'));
        expect(await practiceCoachCatalogResponse(menu, 'user', null, svc)).toEqual({
            status: 503, body: { success: false, error: 'coach_catalog_unavailable' },
        });
    });
});
