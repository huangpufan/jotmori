// Keep infrastructure failure, undiscovered cases and observed editor failures distinct.
import { createHash, randomInt } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
export const specFile = 'feishu-doc-benchmark.spec.ts';
const fixedSeeds = [1709, 4211, 8077];

// Keep the probe bounded. Only retry setup failures before Playwright was launched.
export function runPlaywright(args, env) {
  const command = [process.execPath, 'node_modules/@playwright/test/cli.js', 'test', ...args];
  const direct = () => spawnSync(command[0], command.slice(1), { env, stdio: 'inherit' });
  if (process.platform !== 'linux' || env.JOTMORI_NO_NETNS === '1') return direct();

  const namespace = ['-r', '-n', 'bash', '-c'];
  const probe = spawnSync('unshare', [...namespace, 'ip link set lo up'], { env, timeout: 2000, stdio: 'ignore' });
  if (probe.status !== 0) return direct();

  const run = spawnSync('unshare', [...namespace, 'ip link set lo up && echo ready >&3 && exec "$@" 3>&-', 'bash', ...command],
    { env, stdio: ['inherit', 'inherit', 'inherit', 'pipe'] });
  if (run.signal || run.output?.[3]?.length) return run;
  console.warn('Network namespace setup failed before Playwright started. Using host loopback.');
  return direct();
}

function chooseSeeds(args) {
  if (args.length && (args.length !== 2 || args[0] !== '--explore' || !/^(?:[1-9]|[12]\d|3[0-2])$/.test(args[1]))) {
    throw Error('Usage: npm run benchmark:feishu -- [--explore N] (1–32 extra seeds)');
  }
  const seeds = new Set(fixedSeeds);
  for (const value of (process.env.JOTMORI_FEISHU_SEEDS || '').split(',').filter(Boolean)) {
    if (!/^\d+$/.test(value) || Number(value) > 0xffffffff) throw Error('Expected comma-separated uint32 seeds');
    seeds.add(Number(value));
  }
  const total = seeds.size + Number(args[1] || 0);
  while (seeds.size < total) seeds.add(randomInt(2 ** 32));
  return [...seeds];
}

async function ports() {
  const servers = [];
  try {
    for (let i = 0; i < 2; i++) {
      const server = createServer();
      servers.push(server);
      await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
    }
    return servers.map(server => server.address().port);
  } finally {
    await Promise.all(servers.filter(s => s.listening).map(s => new Promise(ok => s.close(ok))));
  }
}

async function fingerprint() {
  const hashes = {};
  async function hash(path) {
    hashes[path] = createHash('sha256').update(await readFile(path)).digest('hex');
  }
  async function tree(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) {
        if (!['gen', 'target', '__pycache__'].includes(entry.name)) await tree(child);
      } else if (/\.(?:rs|ts|py|html|css|js|json|toml)$/.test(child)) await hash(child);
    }
  }
  for (const dir of ['src', 'crates/notes-core', 'src-tauri']) await tree(dir);
  for (const path of ['tests/' + specFile, 'tests/ui.html', 'tests/ui-adapter.ts', 'tests/server.py',
    'package.json', 'package-lock.json', 'Cargo.toml', 'Cargo.lock', 'tsconfig.json', 'vite.config.ts',
    'playwright.config.ts', 'scripts/benchmark-feishu.mjs']) await hash(path);
  return hashes;
}

export function score(report, exitCode, seeds, setupErrors = []) {
  const planned = { D1: 19, D2: 10, D3: 3, D4: 8, D5: 2, D6: seeds.length };
  const dimensions = Object.fromEntries(Object.entries(planned).map(([id, count]) =>
    [id, { passed: 0, failed: 0, skipped: 0, flaky: 0, total: 0, planned: count }]));
  const failures = [], errors = [...setupErrors], titles = new Set(), seenSeeds = new Set();
  for (const e of report?.errors ?? []) errors.push(e.message ?? e.stack ?? String(e));
  function collect(suite, parents = []) {
    const path = [...parents, suite.title];
    const id = path.find(t => /^D[1-6] /.test(t))?.slice(0, 2);
    for (const spec of suite.specs ?? []) {
      const title = [...path, spec.title].join(' / ');
      if (!id || spec.file !== specFile) { errors.push('Unexpected case ' + title); continue; }
      if (titles.has(title)) errors.push('Duplicate case ' + title);
      titles.add(title);
      if (id === 'D6') seenSeeds.add(spec.title);
      for (const test of spec.tests) {
        const d = dimensions[id];
        d.total++;
        const result = test.results?.[0];
        if (test.status === 'expected' && test.expectedStatus === 'passed' && test.results.length === 1 && result.status === 'passed') {
          d.passed++;
        } else {
          if (test.status === 'skipped') d.skipped++;
          else if (test.status === 'flaky') d.flaky++;
          else d.failed++;
          const messages = (test.results ?? []).flatMap(r => (r.errors ?? []).map(e => e.message ?? e.stack ?? e.value));
          failures.push({ title, outcome: test.status, message: messages.filter(Boolean).join('\n') || result?.status || test.status });
        }
      }
    }
    for (const child of suite.suites ?? []) collect(child, path);
  }
  for (const suite of report?.suites ?? []) collect(suite);
  const stats = report?.stats ?? null;
  const counts = Object.values(dimensions);
  const accepted = exitCode === 0 && !errors.length && !failures.length && !!stats &&
    stats.skipped === 0 && stats.flaky === 0 && stats.unexpected === 0 &&
    stats.expected === titles.size && counts.every(d => d.passed === d.total && d.total === d.planned) &&
    seeds.every(seed => seenSeeds.has('seed ' + seed));
  return { stats, dimensions, failures, errors, accepted };
}

async function main() {
  process.chdir(root);
  const seeds = chooseSeeds(process.argv.slice(2));
  const started = new Date().toISOString();
  const out = 'artifacts/feishu-benchmark';
  await mkdir(out, { recursive: true });
  const directory = await mkdtemp(join(out, 'run-'));
  const reportPath = resolve(directory, 'playwright.json');
  const hashes = await fingerprint();
  const errors = [];
  let report, exitCode = null;
  try {
    const [ui, bridge] = await ports();
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^(http|https|all)_proxy$/i.test(key)) delete env[key];
    delete env.JOTMORI_USE_SEEDS;
    env.NO_PROXY = env.no_proxy = '127.0.0.1,localhost';
    Object.assign(env, { JOTMORI_TEST_UI_PORT: String(ui), JOTMORI_TEST_BRIDGE_PORT: String(bridge),
      JOTMORI_FEISHU_SEEDS: seeds.join(','), PLAYWRIGHT_JSON_OUTPUT_NAME: reportPath });
    if (process.platform === 'linux') Object.assign(env, { DISPLAY: '', WAYLAND_DISPLAY: '' });
    const run = runPlaywright(['tests/' + specFile, '--workers=1', '--retries=0', '--reporter=line,json', '--output', join(directory, 'results')], env);
    exitCode = run.status;
    if (run.error || run.signal) errors.push(String(run.error || run.signal));
    report = JSON.parse(await readFile(reportPath, 'utf8'));
  } catch (e) { errors.push(String(e)); }
  const receipt = { started, finished: new Date().toISOString(), seeds, hashes, platform: process.platform,
    node: process.version, revision: spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout?.trim(),
    report: report ? 'playwright.json' : null, exitCode, ...score(report, exitCode, seeds, errors) };
  const path = join(directory, 'receipt.json');
  await writeFile(path, JSON.stringify(receipt, null, 2) + '\n');
  console.table(receipt.dimensions);
  console.log('Seeds', seeds.join(','), 'accepted', receipt.accepted, path);
  for (const error of receipt.errors) console.error(error);
  process.exitCode = receipt.accepted ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
