import { attachmentTypesForModel } from './assistantAttachmentPolicy.mjs';

/**
 * Direct-provider catalog checked 2026-12-01. The integer multipliers are trial
 * product points per request, independent of usage-based provider billing.
 * Prices below are standard short-context text USD per million input/output
 * tokens, excluding cache, batch, and tools. References:
 * https://platform.claude.com/docs/en/models/overview
 * https://ai.google.dev/gemini-api/docs/models/gemini-4-neon
 * https://ai.google.dev/gemini-api/docs/models/gemini-4-hydrogen
 * https://developers.openai.com/api/docs/models/gpt-6.2-sol
 * https://developers.openai.com/api/docs/models/gpt-6.1-terra
 * https://developers.openai.com/api/docs/models/gpt-6-luna
 */
export const PRACTICE_MODEL_VERIFIED_AT = '2026-12-01';
export const DEFAULT_PRACTICE_MODEL_ID = 'claude-haiku';

const catalog = [
  ['claude-haiku', 'Claude Haiku 5.5', 'anthropic', 'claude-haiku-5-5', 1], // $0.10/$0.50 up to 100K input
  ['gpt-6-luna', 'GPT-6 Luna', 'openai', 'gpt-6-luna', 1], // $0.10/$0.50
  ['gpt-6.1-terra', 'GPT-6.1 Terra', 'openai', 'gpt-6.1-terra', 2], // $1/$5
  ['gemini-4-hydrogen', 'Gemini 4 Hydrogen', 'gemini', 'gemini-4-hydrogen', 4], // $1.50/$7.50
  ['claude-sonnet', 'Claude Sonnet 5.5', 'anthropic', 'claude-sonnet-5-5', 4], // $2/$10
  ['gpt-6.2-sol', 'GPT-6.2 Sol', 'openai', 'gpt-6.2-sol', 4], // $2/$10
  ['gemini-4-neon', 'Gemini 4 Neon', 'gemini', 'gemini-4-neon', 6], // $3/$15
  ['claude-opus', 'Claude Opus 5.5', 'anthropic', 'claude-opus-5-5', 8], // $4/$20
].map(([id, label, provider, modelId, multiplier]) => Object.freeze({ id, label, provider, modelId, multiplier, attachmentTypes: attachmentTypesForModel(modelId) }));

const byId = new Map(catalog.map(model => [model.id, model]));

export function validatePracticeModelMultipliers(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new RangeError('Invalid practice model multipliers');
  }
  for (const [id, points] of Object.entries(value)) {
    if (!byId.has(id) || !Number.isSafeInteger(points) || points < 1 || points > 1000) {
      throw new RangeError('Invalid practice model multiplier');
    }
  }
  return value;
}

function withMultiplier(model, overrides) {
  if (!Object.hasOwn(overrides, model.id)) return model;
  return Object.freeze({ ...model, multiplier: overrides[model.id] });
}

/** Resolve a product ID to its allowlisted provider/API ID and server-owned cost. */
export function resolvePracticeModel(id, modelMultipliers = {}) {
  const model = byId.get(id);
  if (!model) return null;
  return withMultiplier(model, validatePracticeModelMultipliers(modelMultipliers));
}

/**
 * Availability is either a provider map (true, false, or a configuration error code) or a per-model
 * predicate (e.g. for a loopback preview locked to one API model). It represents
 * configuration only. Authorization and model access are confirmed on each call.
 */
export function getPracticeModelCatalog(availability = {}, modelMultipliers = {}) {
  const overrides = validatePracticeModelMultipliers(modelMultipliers);
  const models = catalog.map(base => {
    const model = withMultiplier(base, overrides);
    const filterByModel = typeof availability === 'function';
    const state = filterByModel ? availability(model) : Object.hasOwn(availability, model.provider) && availability[model.provider];
    const available = state === true;
    let reason = filterByModel ? 'model_unavailable' : 'provider_unconfigured';
    if (!filterByModel && typeof state === 'string') {
      // Send a public category even if a caller supplied an unexpected diagnostic.
      reason = ['provider_unconfigured', 'provider_access_denied'].includes(state) ? state : 'provider_unavailable';
    }
    return { ...model, available, reason: available ? null : reason };
  });
  return {
    verifiedAt: PRACTICE_MODEL_VERIFIED_AT,
    defaultModelId: models.find(model => model.available)?.id ?? DEFAULT_PRACTICE_MODEL_ID,
    models,
  };
}
