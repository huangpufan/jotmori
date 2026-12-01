import { defineConfig } from '@playwright/test';
const ui = process.env.JOTMORI_TEST_UI_PORT || 1420;
const bridge = process.env.JOTMORI_TEST_BRIDGE_PORT || 1421;
// The readiness probe runs in this process. Both servers inherit its environment.
for (const key of Object.keys(process.env)) {
  if (/^(http|https|all)_proxy$/i.test(key)) delete process.env[key];
}
const bypass = new Set([...(process.env.NO_PROXY || '').split(','), ...(process.env.no_proxy || '').split(','), '127.0.0.1', 'localhost']);
bypass.delete('');
const noProxy = [...bypass].join(',');
process.env.NO_PROXY = process.env.no_proxy = noProxy;
const serverOptions = { reuseExistingServer: false, timeout: 120_000, env: { NO_PROXY: noProxy, no_proxy: noProxy } };
export default defineConfig({
  metadata: {
    updatePublicScreenshots: process.env.UPDATE_PUBLIC_SCREENSHOTS === '1',
    relaxPerf: process.env.CI === undefined && process.env.JOTMORI_RELAX_PERF === '1',
  },
  testDir: './tests', testMatch: '*.spec.ts', workers: 1, fullyParallel: false,
  // Keep the existing continuous-use release gate on its original population.
  testIgnore: process.env.JOTMORI_USE_SEEDS ? '**/feishu-doc-benchmark.spec.ts' : undefined,
  timeout: 30000, expect: { timeout: 6000 },
  use: { baseURL: `http://127.0.0.1:${ui}`, locale: 'zh-CN', viewport: { width: 440, height: 560 }, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  webServer: [
    { command: 'python3 tests/server.py', url: `http://127.0.0.1:${bridge}/__test/health`, ...serverOptions, gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 } },
    { command: 'npx vite --mode verification --host 127.0.0.1', url: `http://127.0.0.1:${ui}/tests/ui.html`, ...serverOptions },
  ],
});
