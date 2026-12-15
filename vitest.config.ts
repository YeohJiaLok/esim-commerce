import swc from 'unplugin-swc';
import { existsSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// Only TEST_DATABASE_URL is taken from .env; everything else below is fixed for tests.
if (existsSync('.env')) process.loadEnvFile('.env');

// SWC (not esbuild) because Nest's dependency injection needs emitDecoratorMetadata.
export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    include: ['test/**/*.spec.ts'],
    globalSetup: ['test/support/global-setup.ts'],
    // Integration files share one test database: run files one at a time.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
    env: {
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/esim_test?schema=public',
      ADMIN_API_KEY: 'test-admin-key',
      WEBSITE_API_KEY: 'test-website-key',
      INTEGRATION_MODE: 'mock',
      PROVIDER_BASE_URL: 'https://provider.example.com/openapi',
      PROVIDER_ACCOUNT_ID: 'TEST',
      PROVIDER_SECRET: 'test',
      PROVIDER_WEBHOOK_SECRET: 'test-webhook-secret',
      SHOPEE_PARTNER_KEY: 'test-shopee-key',
      SHOPEE_PUSH_URL: 'https://api.example.com/webhooks/shopee',
      SHOPEE_SHOP_ID: '1001',
      LAZADA_APP_KEY: '100200',
      LAZADA_APP_SECRET: 'test-lazada-secret',
      JOB_WORKER_ENABLED: 'false',
      MARKETPLACE_POLL_ENABLED: 'false',
    },
  },
});
