import { defineConfig } from '@playwright/test';
import { E2E_ADMIN_KEY } from './e2e/support.js';

/**
 * Browser tests for the operations console (`npm run test:e2e`).
 *
 * They start the real server on its own database (`esim_e2e`, or E2E_DATABASE_URL), load the
 * seed and the demo into it, then click through the console the way an admin would and check
 * the result through the admin API. Each test puts back what it changed, so they can be re-run.
 * Run `npm run build` first.
 */
const PORT = 3200;
const DATABASE_URL = process.env.E2E_DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/esim_e2e?schema=public';

export default defineConfig({
  testDir: 'e2e',
  testMatch: '**/*.e2e.ts',
  // The tests change shared data (prices, listings): one at a time, in order.
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  retries: 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    // Locally the installed Chrome; CI installs Playwright's Chromium.
    channel: process.env.CI ? undefined : 'chrome',
    viewport: { width: 1440, height: 1000 },
    reducedMotion: 'reduce',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: {
    // Never resets anything: migrate, seed and load the demo only into an empty database.
    command: 'npx prisma migrate deploy && node dist/scripts/seed.js && node dist/scripts/demo.js --if-empty && node dist/src/main.js',
    url: `http://localhost:${PORT}/health`,
    reuseExistingServer: false,
    timeout: 240_000,
    stdout: 'ignore',
    stderr: 'pipe',
    env: {
      NODE_ENV: 'development', // the console connects by itself only in development
      PORT: String(PORT),
      LOG_LEVEL: 'warn',
      DATABASE_URL,
      ADMIN_API_KEY: E2E_ADMIN_KEY,
      WEBSITE_API_KEY: 'e2e-website-key-0001',
      INTEGRATION_MODE: 'mock',
      PROVIDER_BASE_URL: 'https://provider.example.com/openapi',
      PROVIDER_ACCOUNT_ID: 'E2E',
      PROVIDER_SECRET: 'e2e',
      PROVIDER_WEBHOOK_SECRET: 'e2e-webhook-secret',
      SHOPEE_PARTNER_KEY: 'e2e-shopee-key',
      SHOPEE_PUSH_URL: 'https://api.example.com/webhooks/shopee',
      SHOPEE_SHOP_ID: '1001',
      LAZADA_APP_KEY: '100200',
      LAZADA_APP_SECRET: 'e2e-lazada-secret',
      JOB_WORKER_ENABLED: 'false',
      MARKETPLACE_POLL_ENABLED: 'false',
    },
  },
});
