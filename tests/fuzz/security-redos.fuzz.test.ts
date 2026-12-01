// @vitest-environment jsdom
import createDOMPurify from 'dompurify';
import { assert, it } from 'vitest';
import { safeMarkedLexer } from '../../src/editor/safe-marked';
import { sanitizeReadingFragment } from '../../src/editor/html';
import { random } from './oracle';

// Fixed, bounded document shapes. Seeded edits vary content, line endings and size.
const shapes = {
  brackets: (n: number, word: string) => '['.repeat(n) + word + ']'.repeat(n),
  references: (n: number, word: string) => Array.from({ length: n }, (_, i) =>
    '[ref-' + i + ']: /notes/' + i + '\n\n[' + word + '][ref-' + i + ']').join('\n\n'),
  table: (n: number, word: string) => '| A | B | C |\n|---|---|---|\n' + ('| ' + word + ' | 2 | 3 |\n').repeat(n * 4),
  code: (n: number, word: string) => Array.from({ length: n }, (_, i) => {
    const fence = '`'.repeat(3 + i % 6);
    return fence + '\n' + word + '\n' + fence;
  }).join('\n\n'),
  containers: (n: number, word: string) => Array.from({ length: n }, () => '> - *' + word + '*').join('\n'),
  partialHtml: (n: number, word: string) => word.repeat(n) + (n % 2 ? '\n\n<!-- draft' : '\n\n<section'),
};
it.each(Object.entries(shapes))('parses bounded %s edits within the 80 ms budget or selects literal mode', (_, make) => {
  let parsed = 0;
  safeMarkedLexer(make(2, 'warmup'));
  for (let seed = 0; seed < 32; seed++) {
    const rand = random(seed);
    const text = make(2 + rand(23), ['甲', 'word', '🧑‍💻'][rand(3)]).replaceAll('\n', ['\n', '\r\n', '\r'][rand(3)]);
    const start = performance.now();
    const result = safeMarkedLexer(text);
    const elapsed = performance.now() - start;
    if (result !== null) {
      assert(elapsed < 80, 'seed=' + seed + ', ' + elapsed.toFixed(2) + ' ms');
      parsed++;
    }
  }
  assert(parsed > 0, 'expected normal documents to reach the parser');
});

it('strips interactive controls, editor markers and unsafe URLs while preserving safe content', () => {
  const purifier = createDOMPurify(window);
  const controls = [
    '<form><input type=text></form>', '<dialog open>dialog</dialog>', '<label for=editor>label</label>',
    '<div id=panel-body name=editor class="ok markdown-leaf" data-start=4 tabindex=1 popover>note</div>',
    '<svg><title>caption</title><g class=markdown-leaf></g></svg>', '<math><mtext data-start=2>formula</mtext></math>',
    '<a href="javascript:">inert address</a>',
  ];
  for (let seed = 0; seed < 128; seed++) {
    const rand = random(seed);
    const remaining = [...controls];
    const parts = ['<h2 id="sec-1">Heading</h2>', '<input type="checkbox" disabled>', '<a href="#sec-1">local</a>'];
    while (remaining.length) {
      const [fixture] = remaining.splice(rand(remaining.length), 1);
      const markup = fixture.replace(/(<\/?)([a-z]+)/g, (_, open: string, name: string) =>
        open + (rand(2) ? name.toUpperCase() : name));
      parts.splice(rand(parts.length + 1), 0, markup);
    }
    const fragment = sanitizeReadingFragment(parts.join(rand(2) ? '\n' : ''), purifier);
    const message = 'seed=' + seed;
    assert.equal(fragment.querySelector('dialog, label, form, title, [popover], [tabindex], [data-start], .markdown-leaf, #panel-body, [name=editor]'), null, message);
    for (const anchor of fragment.querySelectorAll('[href]')) assert.equal(anchor.getAttribute('href'), '#sec-1', message);
    assert.equal(fragment.querySelectorAll('input').length, 1, message);
    assert(fragment.querySelector('input[type="checkbox"][disabled]'), message);
    assert.equal(fragment.querySelector('h2#sec-1')?.textContent, 'Heading', message);
    assert.equal(fragment.querySelector('a[href="#sec-1"]')?.textContent, 'local', message);
  }
});
