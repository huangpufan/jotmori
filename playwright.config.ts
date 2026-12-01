import { defineConfig } from '@playwright/test';
const ui = process.env.JOTMORI_TEST_UI_PORT || 1420;
const bridge = process.env.JOTMORI_TEST_BRIDGE_PORT || 1421;
const reuse = false;
export default defineConfig({
  testDir: './tests', testMatch: '*.spec.ts', workers: 1, fullyParallel: false,
  // Keep the existing continuous-use release gate on its original population.
  testIgnore: process.env.JOTMORI_USE_SEEDS ? '**/feishu-doc-benchmark.spec.ts' : undefined,
  timeout: 30000, expect: { timeout: 6000 },
  use: { baseURL: `http://127.0.0.1:${ui}`, locale: 'zh-CN', viewport: { width: 440, height: 560 }, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  webServer: [
    { command: 'python3 tests/server.py', url: `http://127.0.0.1:${bridge}/__test/health`, reuseExistingServer: reuse },
    { command: 'npx vite --mode verification --host 127.0.0.1', url: `http://127.0.0.1:${ui}/tests/ui.html`, reuseExistingServer: reuse },
  ],
});
