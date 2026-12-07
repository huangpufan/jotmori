import { existsSync } from 'node:fs';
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

const allowedExceptions = new Set([
  'CommonMark #148', 'CommonMark #191', 'CommonMark #241',
  'CommonMark #602', 'CommonMark #608', 'CommonMark #611', 'CommonMark #612',
  'GFM #657',
]);
const actualExceptions = Object.keys(markedParserDifferenceHTML);
const count = actualExceptions.length;
const unknownExceptions = actualExceptions.filter(id => !allowedExceptions.has(id));
if (unknownExceptions.length) {
  throw Error(`INV-07: unexpected parser exceptions not in accepted baseline: ${unknownExceptions.join(', ')}`);
}
if (count > 8) throw Error(`INV-07: ${count} parser exceptions exceed the ceiling of 8`);
const fixes = await read('src/editor/marked-fixes.md');
const matches = fixes.match(/matches (\d+)\/(\d+) and (\d+)\/(\d+)/);
if (!matches) throw Error('marked-fixes.md missing parser match totals');
const [cmMatched, cmTotal, gfmMatched, gfmTotal] = matches.slice(1).map(Number);
if (count !== (cmTotal - cmMatched) + (gfmTotal - gfmMatched)) {
  throw Error(`Parser match totals in marked-fixes.md disagree with ${count} exceptions`);
}
for (const claim of fixes.matchAll(/(\d+) remaining (?:exceptions|differences)/gi)) {
  if (Number(claim[1]) !== count) throw Error(`marked-fixes.md claims ${claim[0]}, measured ${count}`);
}

const specs = await checkSpecCoverage(caseMinimums());
console.log(`Versions match at ${version}. Parser exceptions: ${count}/8. Benchmark specs covered: ${specs}.`);
const repoRoot = new URL('../', import.meta.url);
const ssotReadmeUrl = new URL('../SSOT/README.md', import.meta.url);
if (existsSync(ssotReadmeUrl)) {
  const git = args => spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  const reviewed = (await read('SSOT/README.md')).match(/^reviewed_through:\s*([0-9a-f]+)$/m)?.[1];
  const head = git(['rev-parse', 'HEAD']).stdout?.trim();
  if (head) {
    const isAncestor = reviewed && git(['merge-base', '--is-ancestor', reviewed, 'HEAD']).status === 0;
    if (!isAncestor) {
      console.warn(`Warning: SSOT reviewed_through=${reviewed || 'missing'} is not an ancestor of HEAD=${head}`);
    } else if (!head.startsWith(reviewed)) {
      const changed = git(['diff', '--name-only', reviewed, 'HEAD']).stdout?.trim().split('\n').filter(Boolean) ?? [];
      const nonMarker = changed.filter(f => f !== 'SSOT/README.md');
      if (nonMarker.length) {
        console.warn(`Warning: SSOT reviewed_through=${reviewed} precedes non-marker changes (${nonMarker.length} files) up to HEAD=${head}`);
      }
    }
  }
}
