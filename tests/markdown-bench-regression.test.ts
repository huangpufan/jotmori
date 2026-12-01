// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { Lexer, marked } from 'marked';
import markedPackage from 'marked/package.json';
import { inlineRuns, sourceBoundary } from '../src/editor/offsets';
import { MarkdownEditor } from '../src/markdown';
import { sanitizedHTML } from '../src/editor/html';
import { safeMarkedLexer } from '../src/editor/safe-marked';
import { buildPathologicalInput, pathological } from './fixtures/markdown-bench/pathological';
import security from './fixtures/markdown-bench/t4-security-xss.json';
import { markedParserDifferenceHTML } from './markdown-parser-differences';
import { corpus } from './markdown-spec-corpus';
import { semanticHTML } from './markdown-spec-dom';

const forbiddenTags = new Set(('style textarea form iframe object embed base meta applet script title xmp ' +
  'noembed noframes plaintext button select option optgroup fieldset legend datalist output noscript foreignobject dialog label').split(' '));
const reservedNames = new Set(('location document window body cookie domain createelement getelementbyid innerhtml ' +
  'eval top parent self frames localstorage sessionstorage constructor __proto__ attributes children forms submit action panel-body save-status').split(' '));
function readingBlock(markdown: string) {
  const block = document.createElement('div');
  sanitizedHTML(block, marked.parse(markdown, { async: false }));
  for (const el of block.querySelectorAll('*')) {
    expect(forbiddenTags.has(el.localName.toLowerCase())).toBe(false);
    if (el.localName === 'input') expect(el.matches('input[type="checkbox" i][disabled]')).toBe(true);
    for (const token of el.classList) expect(token).not.toMatch(/^(?:markdown-|jot-|code-copy|table-cell-content|panel|more-menu|notice|toolbar|statusbar|writing|loading|note-)/);
    for (const { name, value } of el.attributes) {
      expect(name).not.toMatch(/^(?:on|(?:style|srcdoc|data-edit-start|data-edit-end|data-source|popover|popovertarget|popovertargetaction|tabindex|data-start|data-end)$)/i);
      if (name === 'name' || name === 'id') expect(reservedNames.has(value.toLowerCase())).toBe(false);
      if (/^(?:href|xlink:href|src|action|formaction|poster|data|cite|background)$/i.test(name)) {
        expect(value.replace(/[\u0000-\u0020]/g, '')).not.toMatch(/^(?:javascript:|vbscript:|data:(?:text\/html|image\/svg\+xml))/i);
      }
    }
  }
  return block;
}

it.each(security.vectors)('removes unsafe DOM in $id', ({ markdown }) => { readingBlock(markdown); });
const controls: Record<string, [string, string][]> = {
  'note-anchors': [['h2#section-1.station', 'Section'], ['a#ref1[href="#section-1"]', 'jump']],
  heading: [['h2', 'Station log']],
  strikethrough: [['del', 'draft']],
  'safe-image': [['img[src="https://example.org/map.png"][alt="Ridge map"]', '']],
  link: [['a[href="https://example.org/guide"]', 'field guide']],
  emphasis: [['strong', 'pressure'], ['em', 'altitude']],
  code: [['pre > code', '<script>alert(1)</script>']],
  table: [['th:first-child', 'Sensor'], ['th:nth-child(2)', 'Unit'], ['td:first-child', 'Range'], ['td:nth-child(2)', 'metres']],
  task: [['li', 'Calibrate compass'], ['li input[type="checkbox"][checked][disabled]', '']],
  quote: [['blockquote', 'Check the bearing before departure.']],
};
it.each(security.controls)('retains $id content and structure', ({ id, markdown }) => {
  const block = readingBlock(markdown);
  for (const [selector, expected] of controls[id]) expect(block.querySelector(selector)?.textContent?.trim()).toBe(expected);
});
it('filters standalone form controls and preserves both GFM checkbox states', () => {
  const block = readingBlock('<input type="text"><input type="submit"><input><input type="checkbox">\n\n- [ ] open\n- [x] done');
  expect([...block.querySelectorAll('input')].map(box => [box.disabled, box.checked])).toEqual([[true, false], [true, true]]);
});
it('retains ordinary identifiers and makes reading links non-draggable', () => {
  const block = readingBlock('<div id="foo" data-edit-start="2" data-edit-end="3" data-source="note">' +
    '<a name="station" href="#foo">map</a></div>');
  expect(block.querySelector('#foo a[name="station"][draggable="false"]')?.textContent).toBe('map');
});

it('preserves safe classes alongside removed editor classes and reserves panel identifiers', () => {
  const reserved = ['settings', 'panel-close', 'palette-12-title', 'palette-12-results-3', 'alert', 'fetch', 'Math'];
  const block = readingBlock(reserved.map(id => '<span id="' + id + '" name="' + id +
    '" class="station markdown-block table-cell-content jot-test panel-header">note</span>').join(''));
  expect([...block.querySelectorAll('span')].map(el => [el.id, el.getAttribute('name'), el.className]))
    .toEqual(reserved.map(() => ['', null, 'station']));
});

it('keeps the complete T4 population', () => {
  expect([security.vectors, security.controls, pathological.classes].map(rows => new Set(rows.map(row => row.id)).size)).toEqual([52, 10, 25]);
});

it.each(pathological.classes)('bounds parser and renderer time for $id', spec => {
  for (const n of [spec.small_n, spec.large_n]) {
    const source = buildPathologicalInput(spec, n);
    const start = performance.now();
    const tokens = safeMarkedLexer(source);
    const output = tokens ? marked.parser(tokens) : source;
    expect(performance.now() - start).toBeLessThan(500);
    expect(output.length).toBeGreaterThan(0);
  }
});

function open(source: string) {
  // jsdom has no layout. The Chromium suite exercises pointer geometry.
  vi.stubGlobal('ResizeObserver', class { observe() {} });
  vi.stubGlobal('CSS', { supports: () => true });
  const input = document.createElement('textarea');
  const host = document.createElement('section');
  host.append(input);
  document.body.append(host);
  const editor = new MarkdownEditor(input);
  editor.set(source, { start: 0, end: 0, direction: 'none' });
  return { host, editor, input };
}
afterEach(() => { document.body.replaceChildren(); vi.unstubAllGlobals(); });

it('toggles strikethrough on a local selection with Ctrl+Shift+S', () => {
  const source = '# Header\r\n\r\nfirst note';
  const { host, editor, input } = open(source);
  host.querySelector<HTMLElement>('p.markdown-leaf')!.click();
  input.setSelectionRange(0, 5);
  for (const expected of [source.replace('first', '~~first~~'), source]) {
    const key = new KeyboardEvent('keydown', { key: 'S', ctrlKey: true, shiftKey: true, cancelable: true, bubbles: true });
    input.dispatchEvent(key);
    expect(key.defaultPrevented).toBe(true);
    expect(editor.text).toBe(expected);
    expect(input.value.slice(input.selectionStart, input.selectionEnd)).toBe('first');
  }
});

it('clamps a cross-block caret to the shorter neighbor and preserves raw line endings', () => {
  const source = '# Header\r\n\r\nXYZ';
  const { host, editor, input } = open(source);
  input.scrollIntoView = () => {};
  host.querySelector<HTMLElement>('h1.markdown-leaf')!.click();
  input.setSelectionRange(6, 6);
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  expect([input.value, input.selectionStart]).toEqual(['XYZ', 3]);
  input.setSelectionRange(0, 0);
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
  expect([input.value, input.selectionStart]).toEqual(['Header', 0]);
  expect(editor.text).toBe(source);
});

it('preserves cell padding, frontmatter, escaped pipes and mixed line endings on a local edit', () => {
  const source = '---\r\ntitle: Fruit\r\n---\n\n| Item | Qty |\r\n| --- | --- |\r\n| Pear \\| Apple |  |\r\n\nAfter.\n';
  const { host, editor, input } = open(source);
  host.querySelector<HTMLElement>('td:nth-child(2) .table-cell-content')!.click();
  expect(editor.currentMode).toBe('local');
  expect(input.value).toBe('');
  input.setRangeText('7', 0, 0, 'end');
  input.dispatchEvent(new InputEvent('input', { bubbles: true, data: '7', inputType: 'insertText' }));
  editor.render();
  expect(editor.text).toBe(source.replace('|  |', '| 7 |'));
  expect(host.querySelector('td:nth-child(2)')?.textContent).toBe('7');
});

it('keeps extreme nesting editable with its literal source and original newline spelling', () => {
  const source = buildPathologicalInput(pathological.classes.find(c => c.kind === 'stepped-list')!, 64).replaceAll('\n', '\r\n') + '<b>literal</b>';
  const { editor, host, input } = open(source);
  const leaf = host.querySelector<HTMLElement>('pre.markdown-leaf')!;
  expect(leaf.textContent).toBe(source);
  expect(leaf.querySelector('b')).toBeNull();
  leaf.click();
  input.setRangeText('!', input.value.length, input.value.length, 'end');
  input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
  expect(editor.text).toBe(source + '!');
});

it('preserves fenced literals and ordinary balanced inline formatting', () => {
  for (const source of [
    '**word** '.repeat(300),
    '**word**, '.repeat(300),
    '\t' + '*a '.repeat(300),
    '```md\n' + '*_a '.repeat(2000) + '\n```',
    ['   ~~~~', '*a '.repeat(300), '~~~', '*a '.repeat(300), '~~~~'].join('\r\n'),
  ]) {
    expect(safeMarkedLexer(source)).toEqual(marked.lexer(source));
  }
});

it('keeps delimiter-heavy fences inside quotes and lists in the formatted preview', () => {
  const body = '*_word '.repeat(200);
  for (const md of [
    '> ```md\n> ' + body + '\n> ```',
    '- a\n  - b\n\n    ~~~\n    ' + body + '\n    ~~~',
    '- a\n  - b\n\n\t~~~\n\t' + body + '\n\t~~~',
  ]) {
    const tokens = safeMarkedLexer(md);
    expect(tokens).not.toBeNull();
    expect(marked.parser(tokens!)).toContain('<pre><code');
  }
  expect(safeMarkedLexer(Array(150).fill('> *word').join('\n'))).toBeNull();
  for (const prefix of ['> ```\n> code\n', '- ```\n  code\n', '> ~~~\n> ~~~\n', 'prose\n    ```\n', 'prose\n2. ```\n']) {
    expect(safeMarkedLexer(prefix + body)).toBeNull();
  }
});

it('decodes a destination once and respects escaped ampersands, autolinks and titles', () => {
  for (const [dest, expected] of [
    ['p%20&ouml;', 'p%20%C3%B6'], [String.raw`p\&ouml;`, 'p&ouml;'],
    ['p&amp;ouml;', 'p&ouml;'], ['p&#xE4;', 'p%C3%A4'],
  ]) {
    for (const md of ['[note](' + dest + ' "title &ouml;")', '[note]\n\n[note]: ' + dest + ' "title &ouml;"']) {
      const a = readingBlock(md).querySelector('a')!;
      expect([a.getAttribute('href'), a.title]).toEqual([expected, 'title ö']);
    }
  }
  expect(readingBlock('<https://example.org/&ouml;>').querySelector('a')?.getAttribute('href')).toBe('https://example.org/&ouml;');
});

it('keeps the final quoted blank in CommonMark 241 independently editable', () => {
  const source = '>\r\n> foo\r\n>  \r\n';
  const { host, input, editor } = open(source);
  const leaves = [...host.querySelectorAll<HTMLElement>('blockquote .markdown-leaf')];
  const last = leaves.at(-1)!;
  expect(leaves.at(-2)?.dataset.source).toBe('foo');
  last.click();
  expect(input.value).toBe(' ');
  input.setRangeText('note', 0, 1, 'end');
  input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
  expect(editor.text).toBe('>\r\n> foo\r\n> note\r\n');
});

it('maps trimmed text past hidden link syntax and CRLF, preserving raw tokens and hard breaks', () => {
  const md = '  [x](word) \r\n\t**word**  \r\n  last  ';
  const tokens = safeMarkedLexer(md)!;
  const raw: string[] = [], original: string[] = [];
  marked.walkTokens(tokens, t => { raw.push(t.raw); });
  marked.walkTokens(Lexer.lex(md), t => { original.push(t.raw); });
  expect(raw).toEqual(original);
  expect(tokens[0].type === 'paragraph' && tokens[0].text).toBe('[x](word)\n**word**  \n  last');
  const runs = inlineRuns(md, tokens.links);
  expect(runs.map(run => run.text).join('')).toBe('x\nwordlast');
  expect(sourceBoundary(runs, 2, true)).toBe(md.lastIndexOf('word'));
  expect(sourceBoundary(runs, 6, false)).toBe(md.lastIndexOf('word') + 4);
  expect(sourceBoundary(runs, 6, true)).toBe(md.indexOf('last'));
  expect(marked.parseInline('*word*')).toBe('<em>word</em>');
});

it('retires fixed parser exceptions and requires official HTML everywhere else', () => {
  const [major, minor] = markedPackage.version.split('.').map(Number);
  expect(major > 18 || major === 18 && minor >= 4).toBe(true);
  expect(Object.keys(markedParserDifferenceHTML).length).toBeLessThanOrEqual(10);
  const differences: Record<string, string> = {};
  for (const row of corpus) {
    const tokens = safeMarkedLexer(row.markdown);
    expect(tokens, row.suite + ' #' + row.id).not.toBeNull();
    const actual = semanticHTML(marked.parser(tokens!));
    if (actual !== semanticHTML(row.html)) differences[row.suite + ' #' + row.id] = actual;
  }
  expect(differences).toEqual(markedParserDifferenceHTML);
});

it('checks all corpus leaf offsets in jsdom', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} });
  vi.stubGlobal('CSS', { supports: () => true });
  document.body.innerHTML = '<section class="writing"><textarea id="editor"></textarea></section>';
  await import('./markdown-harness');
  const rows = window.__mdHarness.run(corpus, 'inline offsets');
  expect(rows).toHaveLength(680);
  expect(rows.filter(row => row.failures.length || row.unresolved.length)).toEqual([]);
}, 30000);
