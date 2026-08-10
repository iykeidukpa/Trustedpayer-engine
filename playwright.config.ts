import { defineConfig, devices } from '@playwright/test';
import { config as loadEnv } from 'dotenv';
import { resolve } from 'node:path';

loadEnv({ path: resolve(__dirname, '.env') });

const API = process.env.PLAYWRIGHT_API_URL ?? 'http://localhost:4000';
const WEB = process.env.PLAYWRIGHT_WEB_URL ?? 'http://localhost:5173';

/**
 * Part 10 acceptance suite. Assumes the API and web app are already running
 * (`pnpm dev:server` + `pnpm dev:web`). Pure API specs do not need Chromium;
 * browser specs use a single Chromium project.
 */
export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: 1,
  // Neon round-trips make each API fixture ~30–60s; keep headroom per test.
  timeout: 180_000,
  expect: { timeout: 20_000 },
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  use: {
    baseURL: WEB,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'off',
    extraHTTPHeaders: { accept: 'application/json' },
  },
  projects: [
    {
      name: 'api',
      testMatch: /tests\/api\/.*\.spec\.ts/,
      use: { baseURL: API },
    },
    {
      name: 'chromium',
      testMatch: /tests\/e2e\/.*\.spec\.ts/,
      use: { ...devices['Desktop Chrome'], baseURL: WEB },
    },
  ],
});
