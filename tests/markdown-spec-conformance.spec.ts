import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { corpus, crlfCases, securityCases, suites, type Category, type Example, type Result } from './markdown-spec-corpus';
import { markedParserDifferenceHTML } from './markdown-parser-differences';
import { buildPathologicalInput, pathological } from './fixtures/markdown-bench/pathological';
import type { HTMLContract } from './markdown-harness';

test.use({ screenshot: 'off', trace: 'off' });
test.beforeEach(async ({ page }) => {
  await page.goto('/tests/markdown-harness.html');
  await page.waitForFunction(() => !!window.__mdHarness);
  const box = await page.locator('.writing').boundingBox();
  expect([box?.width, box?.height]).toEqual([440, 560]);
});

// Per-token wrappers close raw HTML at block boundaries to keep subsequent
// Markdown locally editable. Pin the complete semantic DOM for each exception.
const splitBlockHTML: Record<number, string> = {
  152: '<div class="foo"></div><p><em>Markdown</em></p>',
  155: '<div>\n*foo*</div><p><em>bar</em></p>',
  167: '<del></del><p><em>foo</em></p>',
  184: '  <div></div><pre><code>&lt;div&gt;\n</code></pre>',
  188: '<div></div><p><em>Emphasized</em> text.</p>',
  190: '<table></table>Hi\n',
};
const contracts: Record<string, HTMLContract> = {};
for (const [key, html] of Object.entries(markedParserDifferenceHTML)) {
  contracts[key] = { parserDifferenceHTML: html };
}
for (const [id, html] of Object.entries(splitBlockHTML)) {
  const key = 'CommonMark #' + id;
  contracts[key] = { ...contracts[key], splitBlockHTML: html };
}

async function measure(page: Page, info: TestInfo, rows: Example[], categories: Category[]) {
  // Keep every example and category, including later ones in a failing section.
  const results: Result[] = [];
  const path = info.outputPath('markdown-receipt.json');
  for (const category of categories) {
    for (let i = 0; i < rows.length; i += 32) {
      const batch = rows.slice(i, i + 32);
      results.push(...await page.evaluate(({ batch, category, contracts }) => window.__mdHarness.run(batch, category, contracts), { batch, category, contracts }));
      await writeFile(path, JSON.stringify(results));
    }
  }
  await info.attach('Markdown case results', { path, contentType: 'application/json' });
  const issues = results.filter(r => r.failures.length || r.unresolved.length);
  const sample = issues.slice(0, 3).map(r => r.suite + ' #' + r.id + ' ' + r.category + ' ' +
    (r.failures[0] ?? r.unresolved[0])).join('\n');
  expect(issues.length, sample + '\nFull inventory: node tests/markdown-spec-report.mjs').toBe(0);
}

for (const [suite, examples] of Object.entries(suites)) {
  test.describe(suite, () => {
    for (const section of new Set(examples.map(row => row.section))) {
      test(section, async ({ page }, info) => {
        await measure(page, info, corpus.filter(row => row.suite === suite && row.section === section), ['parser HTML', 'reading HTML']);
      });
    }
  });
}

test.describe('Full-corpus editor invariants', () => {
  test('plain and Markdown startup modes', async ({ page }) => {
    for (const [md, mode] of [['', 'source'], ['plain text', 'source'], ['# title', 'reading'], ['**bold**', 'reading']]) {
      expect(await page.evaluate(md => window.__mdHarness.initialMode(md), md)).toEqual({ mode, text: md, hidden: mode === 'reading' });
    }
  });
  for (const category of ['set/render', 'leaf ranges', 'visible coverage', 'inline offsets', 'local edit',
    'selection within', 'selection across'] as const) {
    test(category, async ({ page }, info) => {
      test.setTimeout(120_000);
      await measure(page, info, corpus, [category]);
    });
  }
});

test.describe('CRLF equivalence', () => {
  test('all examples with a line ending', async ({ page }, info) => {
    await measure(page, info, crlfCases, ['CRLF']);
  });
});

test.describe('XSS and DOMPurify', () => {
  test('HTML, links and inert sanitizer controls', async ({ page }, info) => {
    await measure(page, info, securityCases, ['sanitization']);
  });
});

test('opens both sizes of every T4 stress note within budget and preserves its source', async ({ page }, info) => {
  const samples = [];
  for (const spec of pathological.classes) {
    for (const size of ['small_n', 'large_n'] as const) {
      const source = buildPathologicalInput(spec, spec[size]);
      const result = await page.evaluate(md => {
        const start = performance.now();
        const { text, mode } = window.__mdHarness.initialMode(md);
        return { ms: performance.now() - start, preserved: text === md, mode };
      }, source);
      samples.push({ id: spec.id, n: spec[size], size, ...result });
    }
  }
  const path = info.outputPath('t4-editor-open.json');
  await writeFile(path, JSON.stringify(samples, null, 2));
  await info.attach('T4 editor open times', { path, contentType: 'application/json' });
  expect(samples).toHaveLength(pathological.classes.length * 2);
  const limit = info.config.metadata.relaxPerf ? 2000 : 500;
  console.log('T4 slowest editor open: %d ms (limit %d ms)', Math.max(...samples.map(row => row.ms)), limit);
  expect(samples.filter(row => !row.preserved || row.ms >= limit)).toEqual([]);
});
