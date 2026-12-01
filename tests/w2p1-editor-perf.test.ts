// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { MarkdownEditor } from '../src/markdown';
import { smartEnter, touchesFence } from '../src/editor/ergonomics';
import { findAllMatches } from '../src/editor/find-replace';
import { offsetRuns } from '../src/editor/selection-bridge';
import { safeMarkedLexer } from '../src/editor/safe-marked';
import { corpus } from './markdown-spec-corpus';
import { marked, type Token } from 'marked';
import { FindHighlights } from '../src/editor/find-highlights';

const caret = (start: number) => ({ start, end: start, direction: 'none' as const });
function measure(run: () => void, samples = 1, setup?: () => void) {
  const times = [];
  for (let i = 0; i < samples; i++) {
    setup?.();
    const start = performance.now();
    run();
    times.push(performance.now() - start);
  }
  return times.sort((a, b) => a - b)[Math.floor(samples / 2)];
}

it('measures real local transitions on 5,000 blocks and one MiB of ASCII Markdown', () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('CSS', { supports: () => true });
  const rows = Array.from({ length: 5000 }, (_, i) => {
    const prefix = i === 0 || i === 2500 ? '- ' : '# ';
    return prefix + ('**row' + i + '** ').padEnd(206, 'x');
  });
  rows[4999] += ' `'.repeat(3) + ' ~~~';
  let note = rows.join('\n');
  note = note.padEnd(2 ** 20, 'z');
  const input = document.createElement('textarea');
  document.body.append(input);
  const editor = new MarkdownEditor(input);
  try {
    const full = measure(() => editor.set(note, caret(0)));
    const blocks = document.querySelectorAll<HTMLElement>('.markdown-block');
    expect(blocks).toHaveLength(5000);
    const target = blocks[2501].querySelector<HTMLElement>('.markdown-leaf')!;
    const open = () => target.click();
    const leave = measure(() => editor.render(), 11, open);
    expect(document.activeElement).toBe(target.closest('.markdown-document'));
    const active = document.querySelectorAll<HTMLElement>('.markdown-leaf')[2501];
    active.click();
    input.value += ' extra';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const lex = vi.spyOn(marked, 'lexer');
    const patch = measure(() => editor.render());
    expect(lex.mock.calls.map(call => call[0])).toEqual([rows[2501] + ' extra\n']);
    lex.mockRestore();
    const leaf = document.querySelector<HTMLElement>('h1')!;
    const source = leaf.dataset.source!;
    const links = {};
    const uncached = measure(() => { offsetRuns(leaf, source, {}); }, 11);
    const cached = measure(() => { offsetRuns(leaf, source, links); }, 11);
    expect(offsetRuns(leaf, source, links)).toBe(offsetRuns(leaf, source, links));
    expect(findAllMatches(note, 'row2501')).toEqual([{ start: note.indexOf('row2501'), end: note.indexOf('row2501') + 7 }]);
    const find = measure(() => { findAllMatches(note, 'row2501'); }, 11);
    const enter = (at: number) => measure(() => { smartEnter(note, caret(at)); }, 5);
    const near = enter(8), middle = enter(note.indexOf('- **row2500') + 8);
    const fenced = '```\n' + note;
    const mid = note.indexOf('- **row2500') + 8;
    expect(touchesFence(fenced, mid, mid)).toBe(true);
    const fenceMiddle = measure(() => { touchesFence(fenced, mid, mid); }, 11);
    console.log('jsdom ms (leave and queries are medians)', { full, leave, patch, uncached, cached, find, near, middle, fenceMiddle });
    expect(editor.text).toBe(note.replace(rows[2501], rows[2501] + ' extra'));
    expect(document.querySelector('.markdown-block')).toBe(blocks[0]);
    expect(leave).toBeLessThan(2);
    expect(patch).toBeLessThan(full);
    expect(near).toBeLessThan(5);
    expect(middle).toBeLessThan(5);
    expect(fenceMiddle).toBeLessThan(5);
  } finally {
    editor.destroy();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  }
}, 180_000);

it('agrees with parsed code rows across the Markdown corpus', () => {
  const failures: string[] = [];
  for (const { markdown, suite, id } of corpus) {
    const text = markdown.replace(/\r\n?/g, '\n');
    const code = new Set<number>();
    const rows = (s: string) => s.split('\n').length - 1;
    const visit = (tokens: Token[], parent: string, base: number) => {
      let cursor = 0;
      for (const token of tokens) {
        const at = parent.indexOf(token.raw, cursor);
        if (at < 0) continue;
        const row = base + rows(parent.slice(0, at));
        if (token.type === 'code') {
          for (let i = 0; i <= rows(token.raw.replace(/\n+$/, '')); i++) code.add(row + i);
        }
        if (token.type === 'list') visit(token.items, token.raw, row);
        if (token.type === 'blockquote' || token.type === 'list_item') visit(token.tokens ?? [], token.text, row);
        cursor = at + token.raw.length;
      }
    };
    visit(safeMarkedLexer(text)!, text, 0);
    let at = 0, row = 0;
    for (const line of text.split('\n')) {
      if (touchesFence(text, at, at) !== code.has(row)) failures.push(JSON.stringify({ suite, id, row, line, text }));
      at += line.length + 1;
      row++;
    }
  }
  expect(failures).toEqual([]);
});

it.each<[string, boolean]>([
  ['[ref]: /target\n    - code', true],
  ['a|b\n-|-\n1|2\n    - code', true],
  ['p\n<a>\n```\n- code', true],
  ['===\n    - paragraph', false],
  ['1. first\n2. next\n\n    - nested', false],
])('recognizes code after %j', (source, expected) => {
  expect(touchesFence(source, source.length, source.length)).toBe(expected);
});

it('distinguishes an interior quoted code blank from a blank before prose', () => {
  for (const [next, inside] of [['>     more', true], ['> plain', false]] as const) {
    const text = '>     code\r\n>\r\n' + next;
    const blank = text.indexOf('>\r');
    expect(touchesFence(text, blank, blank)).toBe(inside);
  }
});

async function withEditor(text: string, test: (editor: MarkdownEditor, input: HTMLTextAreaElement, preview: HTMLElement) => void | Promise<void>) {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('CSS', { supports: () => true });
  const input = document.createElement('textarea');
  document.body.append(input);
  const editor = new MarkdownEditor(input);
  try {
    editor.set(text, caret(0));
    await test(editor, input, input.closest('.markdown-document')!);
  } finally {
    editor.destroy();
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
}

it.each([
  ['# A\r\n\r\nold\r\n\r\n- [ ] todo\r\n\r\n```\r\nx\r\n```\r\n', 'p', ' new **long** &amp;', true],
  ['# A\n\n- old\n- two\n\n# Z', 'li .markdown-leaf', 'new 😀', true],
  ['# A\n\nold line\nnext\n\n# Z', 'p', 'new line\nnext', true],
  ['# A\n\n| col |\n| --- |\n| old |\n\n# Z', 'td .markdown-leaf', 'new', true],
  ['# A\n\n[ref]\n\n[ref]: /target\n\n# Z', 'p', '[ref] again', false],
  ['# A\n\nold\n\n[ref]\n\n# Z', 'p', '[ref]: /target', false],
  ['# A\n\nold\n\n# Z', 'p', 'one\n\n- two', false],
  ['# A\n\nold\n\n# Z', 'p', '<table>', false],
  ['# A\n\n<Title>\n\nswallowed\n\n</Title>\n\nold\n\n# Z', 'h1:last-child', 'new', false],
] as const)('matches a fresh render including shifted leaf ranges for %j', (source, selector, replacement, reused) => {
  return withEditor(source, (editor, input, preview) => {
    const first = preview.querySelector('.markdown-block');
    const last = preview.querySelector('.markdown-block:last-of-type');
    const leaf = preview.querySelector<HTMLElement>(selector)!;
    const start = Number(leaf.dataset.editStart), end = Number(leaf.dataset.editEnd);
    leaf.click();
    input.value = replacement;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    editor.render();
    const text = source.slice(0, start) + replacement.replaceAll('\n', source.includes('\r\n') ? '\r\n' : '\n') + source.slice(end);
    expect(editor.text).toBe(text);
    expect(first === preview.querySelector('.markdown-block')).toBe(reused);
    expect(last === preview.querySelector('.markdown-block:last-of-type')).toBe(reused);
    const blocks = () => [...preview.querySelectorAll('.markdown-block')].map(el => el.outerHTML);
    const patched = blocks();
    editor.set(text, caret(0));
    expect(patched).toEqual(blocks());
  });
});

it('clears pending work on note switch and parses a Markdown paste once', async () => {
  vi.useFakeTimers();
  try {
    await withEditor('# first\n\n```\nx\n```', async (editor, input, preview) => {
      const copy = preview.querySelector<HTMLButtonElement>('.code-copy')!;
      vi.stubGlobal('navigator', { clipboard: { writeText: async () => {} } });
      copy.click();
      await Promise.resolve();
      expect(copy.classList.contains('copied')).toBe(true);
      preview.querySelector<HTMLElement>('h1')!.click();
      input.blur();
      editor.set('plain', caret(0));
      input.value = '# blur bait';
      vi.runAllTimers();
      expect(copy.classList.contains('copied')).toBe(true);
      expect(editor.currentMode).toBe('source');
      const lex = vi.spyOn(marked, 'lexer');
      input.dispatchEvent(new InputEvent('input', { inputType: 'insertFromPaste' }));
      await Promise.resolve();
      expect(lex).toHaveBeenCalledTimes(1);
      expect(editor.currentMode).toBe('reading');
    });
  } finally { vi.useRealTimers(); }
});

it('refreshes a replacement once and reuses sanitized children on an unmodified exit', () => {
  return withEditor('# head\n\ncat **bold** cat', (editor, input, preview) => {
    vi.spyOn(FindHighlights.prototype, 'show').mockImplementation(() => {});
    const p = preview.querySelector('p')!;
    const strong = p.querySelector('strong');
    p.click();
    editor.render();
    expect(p.querySelector('strong')).toBe(strong);
    p.click();
    // The next match remains inside the same field.
    input.scrollIntoView = () => {};
    editor.findMatches('cat');
    const refresh = vi.spyOn(editor.find, 'refresh');
    expect(editor.find.replace('dog')).toBe(true);
    expect(editor.text).toBe('# head\n\ndog **bold** cat');
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

it('reuses a bounded caret mirror across distant source matches and removes it on destroy', async () => {
  const note = ('abcdefghij '.repeat(20) + '\n').repeat(5000);
  let mirror: HTMLElement | null = null;
  await withEditor(note, (editor, input, preview) => {
    input.scrollIntoView = () => {};
    vi.spyOn(preview, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 100));
    vi.spyOn(input, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, -200, 320, 1000));
    Object.defineProperty(input, 'clientWidth', { value: 320 });
    const rect = Object.getOwnPropertyDescriptor(Range.prototype, 'getBoundingClientRect');
    Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect(0, 0, 5, 15) });
    try {
      for (const offset of [note.length >> 1, note.length - 1]) {
        editor.revealRange(offset, offset + 1);
        const found = document.body.querySelector<HTMLElement>('div[style*="visibility: hidden"]');
        expect(found).toBeTruthy();
        if (mirror) expect(found).toBe(mirror);
        mirror = found;
        expect(mirror!.textContent!.length).toBeLessThan(2400);
        expect(input.selectionStart).toBe(offset);
      }
      editor.destroy();
      expect(mirror?.isConnected).toBe(false);
    } finally {
      if (rect) Object.defineProperty(Range.prototype, 'getBoundingClientRect', rect);
      else Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
    }
  });
  expect(document.body.contains(mirror)).toBe(false);
});

it('compares local edit patches with full rendering on the Markdown corpus', () => withEditor('', (editor, input, preview) => {
  for (const { markdown, suite, id } of corpus) {
    editor.set(markdown, caret(0));
    if (editor.currentMode !== 'reading') editor.render();
    const leaves = preview.querySelectorAll<HTMLElement>('.markdown-leaf');
    const leaf = leaves[Math.floor(leaves.length / 2)];
    if (!leaf) continue;
    leaf.click();
    const at = Math.floor(input.value.length / 2);
    input.setRangeText('X', at, at, 'end');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const text = editor.text;
    editor.render();
    const blocks = () => [...preview.querySelectorAll('.markdown-block')].map(el => el.outerHTML);
    const patched = blocks();
    editor.set(text, caret(0));
    if (editor.currentMode !== 'reading') editor.render();
    expect.soft(patched, suite + ' ' + id).toEqual(blocks());
  }
}), 30_000);
