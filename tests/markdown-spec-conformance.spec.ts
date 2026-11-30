import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { corpus, crlfCases, securityCases, suites, type Category, type Example, type Result } from './markdown-spec-corpus';
import type { HTMLContract } from './markdown-harness';

test.use({ screenshot: 'off', trace: 'off' });
test.beforeEach(async ({ page }) => {
  await page.goto('/tests/markdown-harness.html');
  await page.waitForFunction(() => !!window.__mdHarness);
  const box = await page.locator('.writing').boundingBox();
  expect([box?.width, box?.height]).toEqual([440, 560]);
});

// Chromium semantic HTML from Marked 18.2.0. Each case may also match the official HTML.
const markedParserDifferenceHTML: Record<string, string> = {
  'CommonMark #32': '<p><a href="/föö" title="föö">foo</a></p>',
  'CommonMark #33': '<p><a href="/föö" title="föö">foo</a></p>',
  'CommonMark #49': '<p>Foo\n    ***</p>',
  'CommonMark #56': '<p> <em>-</em></p>',
  'CommonMark #70': '<p>foo\n    # bar</p>',
  'CommonMark #87': '<p>Foo\n    ---</p>',
  'CommonMark #93': '<blockquote><p>foo\nbar\n    ===</p></blockquote>',
  'CommonMark #113': '<p>Foo\n    bar</p>',
  'CommonMark #148': '<table><tbody><tr><td><pre>**Hello**,<p><em>world</em>.\n</p></pre><p></p></td></tr></tbody></table>',
  'CommonMark #174': '<blockquote><div>\nfoo</div></blockquote><p>bar</p>',
  'CommonMark #175': '<ul><li><div></div></li><li>foo</li></ul>',
  'CommonMark #191': '<pre><code>&lt;td&gt;\n  Hi\n&lt;/td&gt;\n</code></pre><table>  <tbody><tr>\n  </tr></tbody></table>',
  'CommonMark #222': '<p>  aaa\n bbb</p>',
  'CommonMark #223': '<p>aaa\n             bbb\n                                       ccc</p>',
  'CommonMark #224': '<p>   aaa\nbbb</p>',
  'CommonMark #226': '<p>aaa<br>bbb     </p>',
  'CommonMark #241': '<blockquote><p>foo\n </p></blockquote>',
  'CommonMark #252': '<blockquote><pre><code>code\n</code></pre></blockquote><blockquote><p>   not code</p></blockquote>',
  'CommonMark #255': '<ul><li>one</li></ul><p> two</p>',
  'CommonMark #275': '<p>   foo</p><p>bar</p>',
  'CommonMark #276': '<ul><li>foo</li></ul><p>  bar</p>',
  'CommonMark #280': '<ul><li></li></ul><p>  foo</p>',
  'CommonMark #318': '<ul><li>a</li><li><pre><code>b\n\n</code></pre></li><li>c</li></ul>',
  'CommonMark #503': '<p><a href="foo%20bä">link</a></p>',
  'CommonMark #552': '<p>[\n ]</p><p>[\n ]: /uri</p>',
  'CommonMark #556': '<p><a href="/url" title="title">foo</a> \n[]</p>',
  'CommonMark #587': '<p><img alt="foo" src="/url" title="title"> \n[]</p>',
  'CommonMark #602': '<p>&lt;<a href="https://foo.bar/baz">https://foo.bar/baz</a> bim&gt;</p>',
  'CommonMark #608': '<p>&lt; <a href="https://foo.bar">https://foo.bar</a> &gt;</p>',
  'CommonMark #611': '<p><a href="https://example.com">https://example.com</a></p>',
  'CommonMark #612': '<p><a href="mailto:foo@bar.example.com">foo@bar.example.com</a></p>',
  'CommonMark #645': '<p>foo  </p>',
  'CommonMark #649': '<p>foo \n baz</p>',
  'GFM #657': '<p><strong> <title> &lt;style&gt; &lt;em&gt;&lt;/p&gt;\n&lt;blockquote&gt;\n  &lt;xmp&gt; is disallowed.  &lt;XMP&gt; is also disallowed.\n&lt;/blockquote&gt;</title></strong></p>',
};
expect(Object.keys(markedParserDifferenceHTML).length).toBeLessThanOrEqual(34);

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
