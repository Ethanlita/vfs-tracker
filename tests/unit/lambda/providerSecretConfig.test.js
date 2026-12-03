// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPracticeProviderAvailability, providerConfig } from '../../../lambda-functions/gemini-proxy/practiceCoachService.mjs';

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('@aws-sdk/client-secrets-manager', () => ({
    SecretsManagerClient: class { send(input) { return send(input); } },
    GetSecretValueCommand: class { constructor(input) { Object.assign(this, input); } },
}));
const selected = { provider: 'gemini', modelId: 'gemini-4-hydrogen' };

describe('供应商密钥来源和轮换', () => {
    beforeEach(() => { send.mockReset(); vi.useFakeTimers(); });
    afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

    it('优先选择 AWSCURRENT；短时缓存、强制验收及过期重新读取', async () => {
        vi.stubEnv('GEMINI_API_KEY_SECRET_ID', '/test/rotation');
        vi.stubEnv('GEMINI_API_KEY', 'old-development-value');
        send.mockResolvedValueOnce({ SecretString: 'first' }).mockResolvedValueOnce({ SecretString: 'second' })
            .mockResolvedValueOnce({ SecretString: 'third' });
        expect((await providerConfig(selected)).apiKey).toBe('first');
        expect((await providerConfig(selected)).apiKey).toBe('first');
        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith(expect.objectContaining({ SecretId: '/test/rotation', VersionStage: 'AWSCURRENT' }));
        expect((await providerConfig(selected, true)).apiKey).toBe('second');
        vi.advanceTimersByTime(61_000);
        expect((await providerConfig(selected)).apiKey).toBe('third');
    });

    it('三家独立报告状态，读取失败不会采用旧值，重试后立即恢复', async () => {
        vi.stubEnv('ANTHROPIC_API_KEY_SECRET_ID', '/test/a');
        vi.stubEnv('GEMINI_API_KEY_SECRET_ID', '/test/g');
        vi.stubEnv('OPENAI_API_KEY_SECRET_ID', '/test/o');
        vi.stubEnv('OPENAI_API_KEY', 'stale');
        send.mockImplementation(async ({ SecretId }) => {
            if (SecretId.endsWith('/o')) throw Object.assign(new Error('private'), { name: 'AccessDeniedException' });
            if (SecretId.endsWith('/a')) throw Object.assign(new Error('private'), { name: 'ResourceNotFoundException' });
            return { SecretString: 'test-secret' };
        });
        expect(await getPracticeProviderAvailability()).toEqual({
            anthropic: 'provider_unconfigured', gemini: true, openai: 'provider_access_denied',
        });
        send.mockResolvedValue({ SecretString: 'test-secret' });
        expect(await getPracticeProviderAvailability()).toEqual({ anthropic: true, gemini: true, openai: true });
    });

    it('开发环境继续接受显式环境变量', async () => {
        vi.stubEnv('GEMINI_API_KEY_SECRET_ID', '');
        vi.stubEnv('GEMINI_API_KEY', 'development-only');
        expect((await providerConfig(selected)).apiKey).toBe('development-only');
        expect(send).not.toHaveBeenCalled();
    });
});
