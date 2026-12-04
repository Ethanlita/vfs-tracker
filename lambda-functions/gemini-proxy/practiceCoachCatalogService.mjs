/** Return the model menu and one account's balance. Reading the menu never reserves points. */
import { getPracticeModelCatalog } from './practiceModels.mjs';

const failure = (status, error) => ({ status, body: { success: false, error } });

export async function practiceCoachCatalogResponse(body, userId, logger, services) {
    if (!userId) return failure(401, 'authentication_required');
    if (body?.mode !== 'practice_coach_catalog' || Object.keys(body).length !== 1) {
        return failure(400, 'invalid_coach_request');
    }
    try {
        const { readSettings, availability, readQuota } = services ?? await loadServices();
        const [settings, providers] = await Promise.all([readSettings(), availability()]);
        const account = await readQuota({ userId }, { limit: settings.dailyPoints });
        if (!account.ok) return failure(account.status, account.reason);
        const catalog = getPracticeModelCatalog(providers, settings.modelMultipliers);
        const disabled = new Set(settings.disabledModels);
        const models = catalog.models.map(model => disabled.has(model.id)
            ? { ...model, available: false, reason: 'model_disabled' } : model);
        const { limit, used, remaining, nextResetAt } = account;
        return { status: 200, body: {
            success: true, ...catalog, models,
            ...(process.env.ASSISTANT_ATTACHMENT_ENDPOINT ? { attachmentEndpoint: process.env.ASSISTANT_ATTACHMENT_ENDPOINT } : {}),
            defaultModelId: models.find(model => model.available)?.id ?? catalog.defaultModelId,
            quota: { limit, used, remaining, nextResetAt },
        } };
    } catch {
        logger?.warn('practice_coach_catalog_unavailable');
        return failure(503, 'coach_catalog_unavailable');
    }
}

async function loadServices() {
    const [{ getPracticeProviderAvailability }, { readPracticeCoachQuota }, { readPracticeCoachSettings }] = await Promise.all([
        import('./practiceCoachService.mjs'), import('./practiceCoachQuota.mjs'), import('./practiceCoachSettings.mjs'),
    ]);
    return { availability: getPracticeProviderAvailability, readQuota: readPracticeCoachQuota,
        readSettings: readPracticeCoachSettings };
}
