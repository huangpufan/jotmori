import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests', testMatch: '*.spec.ts', workers: 1, fullyParallel: false,
  timeout: 30000, expect: { timeout: 6000 },
  use: { baseURL: 'http://127.0.0.1:1420', viewport: { width: 440, height: 560 }, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  webServer: [
    { command: 'python3 tests/server.py', url: 'http://127.0.0.1:1421/__test/health', reuseExistingServer: !process.env.CI },
    { command: 'npx vite --mode verification --host 127.0.0.1', url: 'http://127.0.0.1:1420/tests/ui.html', reuseExistingServer: !process.env.CI },
  ],
});
