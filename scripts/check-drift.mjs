import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { caseMinimums, checkSpecCoverage } from './benchmark-markdown.mjs';
import { markedParserDifferenceHTML } from '../tests/markdown-parser-differences.ts';

const read = path => readFile(new URL('../' + path, import.meta.url), 'utf8');
const pkg = JSON.parse(await read('package.json'));
const tauri = JSON.parse(await read('src-tauri/tauri.conf.json'));
const cargo = (await read('src-tauri/Cargo.toml')).split(/^\[/m).find(section => section.startsWith('package]'));
const version = cargo?.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
if (!version || pkg.version !== version || tauri.version !== version) {
  throw Error(`Version mismatch: package=${pkg.version}, tauri=${tauri.version}, Cargo=${version}`);
}

const count = Object.keys(markedParserDifferenceHTML).length;
if (count > 10) throw Error(`INV-07: ${count} parser exceptions exceed the ceiling of 10`);
const fixes = await read('src/editor/marked-fixes.md');
const matches = fixes.match(/matches (\d+)\/(\d+) and (\d+)\/(\d+)/);
if (matches) {
  const [cmMatched, cmTotal, gfmMatched, gfmTotal] = matches.slice(1).map(Number);
  if (count !== (cmTotal - cmMatched) + (gfmTotal - gfmMatched)) {
    throw Error(`Parser match totals in marked-fixes.md disagree with ${count} exceptions`);
  }
}
for (const claim of fixes.matchAll(/(\d+) remaining (?:exceptions|differences)/gi)) {
  if (Number(claim[1]) !== count) throw Error(`marked-fixes.md claims ${claim[0]}, measured ${count}`);
}

const specs = await checkSpecCoverage(caseMinimums());
console.log(`Versions match at ${version}. Parser exceptions: ${count}/10. Benchmark specs covered: ${specs}.`);
const reviewed = (await read('SSOT/README.md')).match(/^reviewed_through:\s*([0-9a-f]+)$/m)?.[1];
const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: new URL('../', import.meta.url), encoding: 'utf8' }).stdout?.trim();
if (!head || !reviewed || !head.startsWith(reviewed)) {
  console.warn(`Warning: SSOT reviewed_through=${reviewed} differs from HEAD=${head || 'unknown'}`);
}
