/** @file 独立本机试玩配置。普通开发和生产构建不会启用临时账号服务。 */
import { defineConfig, mergeConfig } from 'vite';
import appConfig from '../../../vite.config.js';
import { voiceAssistantPreview } from './server.mjs';

export default defineConfig(async env => mergeConfig(
  typeof appConfig === 'function' ? await appConfig(env) : appConfig,
  { plugins: [voiceAssistantPreview()], server: { host: '127.0.0.1', port: 4175, strictPort: true } }
));
