// Node 22.18+ can read the shared TypeScript corpus via native type stripping.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { categories, corpus, crlfCases, securityCases, variants } from './markdown-spec-corpus.ts';

const root = process.argv[2] ?? 'test-results';
function receipts(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return receipts(path);
    return entry.name === 'markdown-receipt.json' ? JSON.parse(readFileSync(path, 'utf8')) : [];
  });
}
const key = r => JSON.stringify([r.suite, r.id, r.category]);
const observed = new Map();
for (const row of receipts(root)) {
  if (observed.has(key(row))) throw Error('Duplicate observation ' + key(row) + '. Use a clean, single-run output directory.');
  observed.set(key(row), row);
}

const planned = categories.flatMap(category =>
  (category === 'CRLF' ? crlfCases : category === 'sanitization' ? securityCases : corpus)
    .map(({ suite, section, id }) => ({ suite, section, id, category })));
const results = planned.map(row => {
  const actual = observed.get(key(row));
  const status = !actual ? 'missing' : actual.failures.length ? 'failed' : actual.unresolved.length ? 'unresolved'
    : actual.checks ? 'passed' : 'inapplicable';
  return { ...row, ...actual, status };
});
const expectedKeys = new Set(planned.map(key));
for (const k of observed.keys()) if (!expectedKeys.has(k)) throw Error('Unexpected receipt ' + k);

const statuses = ['passed', 'failed', 'inapplicable', 'unresolved', 'missing'];
const counts = rows => statuses.map(status => rows.filter(r => r.status === status).length).join(' | ');
const print = console.log;
print('# Markdown editor browser baseline\n');
print('Each category counts distinct examples. A failure in any applicable assertion fails that example in that category. Missing means no browser receipt. Inapplicable means the case ran and had no eligible target. Unresolved means the independent selection probe could not certify a source span.\n');
print('| Category | Planned | Passed | Failed | Inapplicable | Unresolved | Missing |');
print('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
for (const category of categories) {
  const rows = results.filter(r => r.category === category);
  print('| ' + category + ' | ' + rows.length + ' | ' + counts(rows) + ' |');
}
print('\n## Examples by section\n');
print('A section pass requires all applicable categories, including CRLF and sanitizer checks. Each example counts once. Known failures take precedence over unknown outcomes.\n');
print('| Suite | Section | Examples | Passed | Failed | Unknown |');
print('| --- | --- | ---: | ---: | ---: | ---: |');
const sections = Map.groupBy([...corpus, ...variants], r => r.suite + ' / ' + r.section);
for (const examples of sections.values()) {
  const { suite, section } = examples[0];
  const rows = results.filter(r => r.suite === suite && r.section === section);
  const failed = new Set(rows.filter(r => r.status === 'failed').map(r => r.id));
  const unknown = new Set(rows.filter(r => ['missing', 'unresolved'].includes(r.status) && !failed.has(r.id)).map(r => r.id));
  print('| ' + [suite, section, examples.length, examples.length - failed.size - unknown.size, failed.size, unknown.size].join(' | ') + ' |');
}
print('\n## Section and invariant breakdown\n');
print('Cells give passed / failed / inapplicable / unresolved / missing. A dash means the section has no planned case for that check.\n');
print('| Section | ' + categories.join(' | ') + ' |');
print('| --- | ' + categories.map(() => '---').join(' | ') + ' |');
for (const [section, examples] of sections) {
  const rows = results.filter(r => r.suite === examples[0].suite && r.section === examples[0].section);
  const cells = categories.map(c => {
    const subset = rows.filter(r => r.category === c);
    return subset.length ? counts(subset).replaceAll(' | ', '/') : '–';
  });
  print('| ' + [section, ...cells].join(' | ') + ' |');
}
print('\n## Individual failures and unresolved probes\n');
const issues = results.filter(row => row.failures?.length || row.unresolved?.length);
if (!issues.length) print('No failure or unresolved-probe receipts were recorded. See the missing column for unobserved cases.');
for (const { suite, id, section, category, failures, unresolved } of issues) {
  print('### ' + suite + ' #' + id + ' · ' + section + ' · ' + category + '\n');
  print('~~~~text');
  for (const reason of failures) print(reason);
  for (const reason of unresolved) print('Unresolved: ' + reason);
  print('~~~~\n');
}

if (process.argv[3]) {
  const vitest = JSON.parse(readFileSync(process.argv[3], 'utf8'));
  const tests = vitest.testResults.flatMap(file => file.assertionResults);
  print('\n## Vitest in Node\n');
  print('Tests below count inline inputs from the block lexer. One example may contribute several inputs or none. Entity decoding skips only the individual input that raised the missing-document exception. The UTF-16 control is counted separately.\n');
  print('| Section | Inputs | Passed | Failed | Skipped |');
  print('| --- | ---: | ---: | ---: | ---: |');
  for (const name of sections.keys()) {
    const cases = tests.filter(t => t.ancestorTitles.some(a => a.startsWith(name + ' #')));
    if (cases.length) print('| ' + [name, cases.length, ...['passed', 'failed', 'skipped'].map(s => cases.filter(t => t.status === s).length)].join(' | ') + ' |');
  }
  print('\n' + vitest.numTotalTests + ' tests, ' + vitest.numPassedTests + ' passed, ' + vitest.numFailedTests + ' failed, ' + vitest.numPendingTests + ' skipped.\n');
  for (const t of tests.filter(t => t.status === 'failed')) {
    print('### ' + t.fullName + '\n');
    print('~~~~text\n' + t.failureMessages.map(m => m.split(/\n\s+at /)[0]).join('\n') + '\n~~~~\n');
  }
  print('Skipped inputs: ' + tests.filter(t => t.status === 'skipped').map(t => t.fullName).join(', ') + '.');
}

// Optional parser-only evidence on a host where Chromium cannot launch. The
// caller supplies jsdom. Its results never enter the browser counts above.
if (process.argv[4]) {
  const { JSDOM } = createRequire(import.meta.url)(process.argv[4]);
  const { marked } = await import('marked');
  const { semanticHTML } = await import('./markdown-spec-dom.ts');
  const { window } = new JSDOM();
  for (const name of ['document', 'Element', 'Text']) globalThis[name] = window[name];
  print('\n## Offline parser comparison\n');
  print('The installed Marked parser ran on all 680 original inputs. This lane compares its HTML to the fixtures with the same semantic comparison and the HTML tree builder supplied by ' + window.navigator.userAgent + '. It exercises parsing only.\n');
  print('| Section | Passed | Failed | Failing examples |');
  print('| --- | ---: | ---: | --- |');
  const failures = [];
  for (const [name, examples] of sections) {
    if (examples[0].suite === 'Controls') continue;
    const bad = [];
    for (const row of examples) {
      const expected = semanticHTML(row.html);
      const actual = semanticHTML(marked.parse(row.markdown, { async: false }));
      if (actual !== expected) {
        bad.push(row.id);
        failures.push({ row, expected, actual });
      }
    }
    print('| ' + [name, examples.length - bad.length, bad.length, bad.join(', ')].join(' | ') + ' |');
  }
  print('\n' + (corpus.length - failures.length) + ' passed, ' + failures.length + ' failed.\n');
  for (const { row, expected, actual } of failures) {
    print('### ' + row.suite + ' #' + row.id + ' · ' + row.section + '\n');
    print('~~~~text\nExpected ' + JSON.stringify(expected) + '\nActual   ' + JSON.stringify(actual) + '\n~~~~\n');
  }
  window.close();
}
