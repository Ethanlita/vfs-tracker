// @vitest-environment node
/** @file 验证部署探测使用 Lambda 直接调用，并且不经过账户、配额和模型生成。 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handler } from '../../../lambda-functions/gemini-proxy/index.mjs';
import { getPracticeProviderAvailability } from '../../../lambda-functions/gemini-proxy/practiceCoachService.mjs';
import { getUserRateLimitData } from '../../../lambda-functions/gemini-proxy/rateLimiter.mjs';
import { practiceCoachCatalogResponse } from '../../../lambda-functions/gemini-proxy/practiceCoachCatalogService.mjs';

vi.mock('@google/generative-ai', () => ({ GoogleGenerativeAI: vi.fn() }));
vi.mock('../../../lambda-functions/gemini-proxy/practiceCoachService.mjs', () => ({
    getPracticeProviderAvailability: vi.fn(), practiceCoachResponse: vi.fn(), providerConfig: vi.fn(),
}));
vi.mock('../../../lambda-functions/gemini-proxy/practiceCoachCatalogService.mjs', () => ({ practiceCoachCatalogResponse: vi.fn() }));
vi.mock('../../../lambda-functions/gemini-proxy/voiceAssistantService.mjs', () => ({ dispatchVoiceAssistant: vi.fn() }));
vi.mock('../../../lambda-functions/gemini-proxy/adminFeedback.mjs', () => ({ adminFeedback: vi.fn() }));
vi.mock('../../../lambda-functions/gemini-proxy/rateLimiter.mjs', async importOriginal => ({
    ...await importOriginal(), getUserRateLimitData: vi.fn(), getRateLimitConfig: vi.fn(),
}));

const probe = { source: 'vfs-tracker.deploy', kind: 'provider-readiness' };
const ready = { anthropic: true, openai: true, gemini: true };

describe('部署时的供应商配置探测', () => {
    beforeEach(() => vi.resetAllMocks());

    it('直接事件每次读取当前状态，只返回三家供应商的就绪结果', async () => {
        const denied = { ...ready, openai: 'provider_access_denied' };
        getPracticeProviderAvailability.mockResolvedValueOnce(denied).mockResolvedValueOnce(ready);
        expect(await handler(probe)).toEqual(denied);
        expect(await handler(probe)).toEqual(ready);
        expect(getPracticeProviderAvailability).toHaveBeenCalledTimes(2);
        expect(getUserRateLimitData).not.toHaveBeenCalled();
        expect(practiceCoachCatalogResponse).not.toHaveBeenCalled();
    });

    it.each([
        ['匿名', {}], ['已登录', { authorizer: { claims: { sub: 'test-owner' } } }],
    ])('%s HTTP 请求中的同名 JSON 不能触发探测或查询账户', async (_name, requestContext) => {
            const response = await handler({ httpMethod: 'POST', path: '/gemini-proxy',
                requestContext, body: JSON.stringify(probe) });
            expect(response.statusCode).toBe(400);
            expect(getPracticeProviderAvailability).not.toHaveBeenCalled();
            expect(getUserRateLimitData).not.toHaveBeenCalled();
        });

    it('携带探测字段的 API Gateway 事件仍检查普通目录请求的身份', async () => {
        const response = await handler({ ...probe, httpMethod: 'POST', requestContext: {},
            body: JSON.stringify({ mode: 'practice_coach_catalog' }) });
        expect(response.statusCode).toBe(401);
        expect(getPracticeProviderAvailability).not.toHaveBeenCalled();
        expect(getUserRateLimitData).not.toHaveBeenCalled();
        expect(practiceCoachCatalogResponse).not.toHaveBeenCalled();
    });
});
