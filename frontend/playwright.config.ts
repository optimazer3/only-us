import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  timeout: 90_000,
  use: {
    baseURL: process.env.ONLY_US_TEST_ORIGIN ?? 'http://localhost:5173',
    browserName: 'chromium',
    launchOptions: { executablePath: process.env.ONLY_US_CHROMIUM },
  },
});
