/** @file 在独立回环端口执行完整工作台试玩，不使用站内账号。 */
import { defineConfig, devices } from '@playwright/test';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  testDir: '.', testMatch: ['workspace.spec.js', 'attachments.spec.js'], timeout: 90_000, expect: { timeout: 12_000 },
  workers: 1, reporter: 'list', use: { baseURL: 'http://127.0.0.1:4175', ...devices['Desktop Chrome'],
    trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  webServer: {
    cwd: fileURLToPath(new URL('../../../', import.meta.url)),
    command: 'npm exec -- vite --config tests/browser/voice-assistant-preview/vite.config.mjs --host 127.0.0.1 --port 4175 --strictPort',
    url: 'http://127.0.0.1:4175/tests/browser/voice-assistant-preview/index.html', reuseExistingServer: false,
    timeout: 120_000,
  },
});
