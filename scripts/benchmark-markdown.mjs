// Run the app UI and its Rust/SQLite bridge on private ports. Preserve both
// the exact case results and the source fingerprints needed for comparison.
import { createHash, randomInt } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, relative, resolve } from 'node:path';
import { runPlaywright, specFile as feishuSpec } from './benchmark-feishu.mjs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
export function caseMinimums(extraSeeds = 0) {
  return {
    'app.spec.ts': 10, 'markdown.spec.ts': 7, 'markdown-caret.spec.ts': 23, 'markdown-drag.spec.ts': 17,
    'markdown-copy.spec.ts': 3, 'markdown-hit-regression.spec.ts': 7, 'markdown-selection.spec.ts': 6,
    'markdown-states.spec.ts': 16, 'markdown-transition-matrix.spec.ts': 9, 'markdown-wrap.spec.ts': 3,
    'markdown-spec-conformance.spec.ts': 42,
    'markdown-use.spec.ts': 48 + 4 * extraSeeds,
    'transition-isolation.spec.ts': 1,
    'w1-editor-p0.spec.ts': 14,
    'w2a-editor.spec.ts': 17,
    'v020-features.spec.ts': 15,
    'w2f3-maintenance.spec.ts': 6,
  };
}

export async function checkSpecCoverage(minimumCases) {
  const claimed = new Set([...Object.keys(minimumCases), feishuSpec]);
  const actual = (await readdir(new URL('../tests/', import.meta.url))).filter(name => name.endsWith('.spec.ts'));
  const unclaimed = actual.filter(name => !claimed.has(name));
  const stale = [...claimed].filter(name => !actual.includes(name));
  if (unclaimed.length || stale.length) {
    throw Error(`Spec coverage mismatch: unclaimed=[${unclaimed}], missing files=[${stale}]`);
  }
  return actual.length;
}

async function main() {
  process.chdir(root);
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--explore' || !/^(?:[1-9]|[12]\d|3[0-2])$/.test(args[1]))) {
    throw Error('Usage: npm run benchmark:markdown -- --explore N (1 to 32 additional seeds)');
  }
  const fixedSeeds = [1709, 4211, 8077];
  const seeds = new Set(fixedSeeds);
  for (const value of (process.env.JOTMORI_USE_SEEDS || '').split(',').filter(Boolean)) {
    if (!/^\d+$/.test(value) || Number(value) > 0xffffffff) throw Error('Expected comma-separated uint32 seeds');
    seeds.add(Number(value));
  }
  const total = seeds.size + Number(args[1] || 0);
  while (seeds.size < total) seeds.add(randomInt(2 ** 32));
  const minimumCases = caseMinimums(seeds.size - fixedSeeds.length);
  await checkSpecCoverage(minimumCases);
  const seedList = [...seeds].join(',');
  console.log('Continuous-use seeds', seedList);
  const out = 'artifacts/markdown-benchmark';
  await mkdir(out, { recursive: true });
  const directory = await mkdtemp(join(out, 'run-'));
  const report = join(directory, 'playwright.json');
  const servers = [];
  async function port() {
    const server = createServer();
    servers.push(server);
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    return server.address().port;
  }
  const [ui, bridge] = [await port(), await port()];
  for (const server of servers) await new Promise(resolve => server.close(resolve));

  const hashes = {};
  async function fingerprint(path) {
    for (const entry of await readdir(path, {withFileTypes: true})) {
      const name = join(path, entry.name);
      if (entry.isDirectory()) {
        if (['target', 'gen', '__pycache__'].includes(entry.name)) continue;
        await fingerprint(name);
      } else if (/\.(?:rs|ts|py|html|css|js|json|toml)$/.test(name)) {
        hashes[name] = createHash('sha256').update(await readFile(name)).digest('hex');
      }
    }
  }
  for (const path of ['src', 'crates/notes-core', 'src-tauri', 'tests']) await fingerprint(path);
  for (const path of ['package.json', 'package-lock.json', 'Cargo.toml', 'Cargo.lock', 'playwright.config.ts', 'vite.config.ts', 'scripts/benchmark-markdown.mjs', 'scripts/benchmark-feishu.mjs']) {
    hashes[path] = createHash('sha256').update(await readFile(path)).digest('hex');
  }

  const started = new Date().toISOString();
  const childEnv = { ...process.env };
  for (const key of ['http_proxy', 'https_proxy', 'all_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) delete childEnv[key];
  childEnv.NO_PROXY = childEnv.no_proxy = '127.0.0.1,localhost';
  const result = runPlaywright(['--workers=1','--retries=0','--reporter=line,json',
    '--output', join(directory,'results')], {
    ...childEnv, ...(process.platform === 'linux' ? {DISPLAY:'', WAYLAND_DISPLAY:''} : {}),
    JOTMORI_USE_SEEDS: seedList, JOTMORI_TEST_UI_PORT: String(ui), JOTMORI_TEST_BRIDGE_PORT: String(bridge),
    PLAYWRIGHT_JSON_OUTPUT_NAME: report,
  });
  const cases = [];
  function collect(suite, titles = []) {
    const parents = [...titles, suite.title];
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests) {
        cases.push({ file: spec.file, title: [...parents, spec.title].join(' / '), outcome: test.status,
          expectedStatus: test.expectedStatus,
          attempts: test.results.map(r => ({status: r.status, durationMs: r.duration,
            attachments: r.attachments.filter(a => a.path).map(a => relative(directory, a.path))})) });
      }
    }
    for (const child of suite.suites ?? []) collect(child, parents);
  }
  let stats;
  try {
    const parsed = JSON.parse(await readFile(report, 'utf8'));
    stats = parsed.stats;
    parsed.suites.forEach(suite => collect(suite));
  } catch { /* A missing or incomplete runner report rejects the run. */ }
  const missing = Object.entries(minimumCases).filter(([file, min]) => cases.filter(c => c.file === file).length < min).map(([file]) => file);
  const everyPassed = cases.every(c => c.expectedStatus === 'passed' && c.attempts.length === 1 && c.attempts[0].status === 'passed');
  const ok = result.status === 0 && !missing.length && stats?.expected === cases.length && everyPassed &&
    stats.skipped === 0 && stats.flaky === 0 && stats.unexpected === 0;
  await writeFile(join(directory,'receipt.json'), JSON.stringify({started, finished:new Date().toISOString(), node:process.version,
    platform:process.platform, seeds:[...seeds], hashes, report:relative(directory,report), stats, minimumCases, missing, cases,
    exitCode:result.status, accepted:ok},null,2) + '\n');
  console.log('Markdown benchmark receipt', join(directory,'receipt.json'));
  process.exitCode = ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
