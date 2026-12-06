// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { Lexer, marked, type TokensList } from 'marked';
import { MarkdownEditor } from '../src/markdown';
import { EditHistory } from '../src/history';
import { evaluateMathAt } from '../src/editor/math-eval';
import { corpus } from './markdown-spec-corpus';
import { readingHTML, semanticHTML } from './markdown-spec-dom';

const caret = (at: number) => ({ start: at, end: at, direction: 'none' as const });
let editor: MarkdownEditor;
function mount(source: string, at = 0) {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('CSS', { supports: () => true });
  document.body.innerHTML = '<div class="writing"><textarea id="editor"></textarea></div>';
  const input = document.querySelector('textarea')!;
  input.scrollIntoView = () => {};
  editor = new MarkdownEditor(input);
  editor.set(source, caret(at));
  return { input, preview: input.parentElement! };
}
afterEach(() => {
  editor?.destroy();
  document.body.replaceChildren();
  window.getSelection()?.removeAllRanges();
  vi.unstubAllGlobals();
});

function raws(tokens: TokensList) {
  const result: string[] = [];
  marked.walkTokens(tokens, token => { result.push(token.raw); });
  return result;
}
for (const id of ['174', '175']) {
  const fixture = corpus.find(row => row.suite === 'CommonMark' && row.id === id)!;
  it.each(['\n', '\r\n'])('renders CommonMark #' + id + ' and edits its following sibling with %j', nl => {
    const source = fixture.markdown.replaceAll('\n', nl);
    const tokens = marked.lexer(source);
    expect(semanticHTML(marked.parser(tokens))).toBe(semanticHTML(fixture.html));
    expect(raws(tokens)).toEqual(raws(Lexer.lex(source)));
    const { input, preview } = mount(source);
    expect(readingHTML(preview)).toBe(semanticHTML(fixture.html));
    const word = id === '174' ? 'bar' : 'foo';
    const leaf = preview.querySelector<HTMLElement>('[data-source="' + word + '"]')!;
    const start = source.lastIndexOf(word);
    expect([Number(leaf.dataset.editStart), Number(leaf.dataset.editEnd)]).toEqual([start, start + word.length]);
    leaf.click();
    expect(input.value).toBe(word);
    input.setRangeText('next', 0, word.length);
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
    expect(editor.text).toBe(source.slice(0, start) + 'next' + source.slice(start + word.length));
  });
}

it.each([
  ['2 + 3 * 4', '14'], ['(2 + 3) * 4', '20'], ['-2^2', '-4'], ['(+2)^-2', '0.25'],
  ['2^3^2', '512'], ['0.1 + 0.2', '0.3'], ['200 * 15%', '30'], ['17 % 5', '2'],
  ['1_200 / 4 - .5', '299.5'], ['(1,234.5 + 5.5) / 2', '620'], ['2026-12-07', '2007'],
])('evaluates the selected expression %s', (expr, result) => {
  const source = '【' + expr + '】';
  expect(evaluateMathAt(source, 1, source.length - 1)).toEqual({
    start: 1, end: source.length - 1, insert: expr + ' = ' + result, result,
  });
});

it.each(['- Lunch: 1,200 * 3', '> - [ ] 1,200 * 3', '## 1,200 * 3', '> 1. 1,200 * 3 ='])(
  'splices only the answer into a prefixed CRLF line %s', line => {
    const source = 'before\r\n' + line + '  \r\nafter', end = source.indexOf('  \r');
    const edit = evaluateMathAt(source, end - 2, end - 2)!;
    expect(edit).toEqual({ start: end, end, insert: line.endsWith('=') ? ' 3600' : ' = 3600', result: '3600' });
    expect(source.slice(0, edit.start) + edit.insert + source.slice(edit.end)).toBe(
      'before\r\n' + line + edit.insert + '  \r\nafter');
  });
it('appends after an explicitly selected equals sign', () => {
  expect(evaluateMathAt('2*3=', 0, 4)?.insert).toBe('2*3= 6');
});
it.each(['42', '2026', '> Date: 2026-12-07', '1 / 0', '(1/0)^0', '0 % 0', 'NaN+1', '1^999999',
  '1,2 + 3', '1__2 + 3', '1 2 + 3', '1 +', '2**3', '((2+3)', 'x + 1', '2 * process.exit()',
  '('.repeat(33) + '1+1' + ')'.repeat(33), '1+'.repeat(128) + '1'])('rejects %s', source => {
  expect(evaluateMathAt(source, 0, 0)).toBeNull();
});

it('copies original Markdown from a backward reading selection, preserving CRLF and the live range', () => {
  const source = '# alpha\r\n\r\n**beta**!';
  const { preview } = mount(source);
  editor.set(source, { start: 2, end: 5, direction: 'backward' });
  const a = preview.querySelector('h1')!.firstChild!, b = preview.querySelector('strong')!.firstChild!;
  const live = window.getSelection()!;
  live.setBaseAndExtent(b, 2, a, 1);
  expect(editor.getSelectedMarkdown()).toBe('lpha\r\n\r\n**be');
  expect([live.anchorNode, live.anchorOffset, live.focusNode, live.focusOffset]).toEqual([b, 2, a, 1]);
  live.collapse(a, 1);
  expect(editor.getSelectedMarkdown()).toBe(source);
  expect(editor.text).toBe(source);
});

const table = 'intro\r\n\r\n> | a\\|b | c |\r\n> | --- |  ----  |\r\n> | 1 | two |\r\n\r\nafter';
it.each(['reading', 'local', 'source'])('cycles the selected column from %s mode and undoes each step', mode => {
  const at = table.indexOf('two');
  const { input, preview } = mount(table, at);
  const leaf = preview.querySelector<HTMLElement>('[data-source="two"]')!;
  if (mode === 'local') leaf.click();
  if (mode === 'source') editor.toggleSourceMode();
  if (mode === 'reading') window.getSelection()!.setBaseAndExtent(leaf.firstChild!, 2, leaf.firstChild!, 0);
  const history = new EditHistory();
  const state = () => ({ text: editor.text, selection: editor.getSelection() });
  let before = state();
  input.addEventListener('beforeinput', () => { before = state(); });
  input.addEventListener('input', () => history.record(before, state(), 'insertReplacementText'));
  const steps = [table];
  for (const [index, delimiter] of [':----:', '----:', ':----', '----'].entries()) {
    expect(editor.cycleTableAlignment()).toBe(true);
    steps.push(table.replace('----', delimiter));
    expect(editor.text).toBe(steps.at(-1));
    expect(history.entryCount).toBe(index + 1);
  }
  for (const expected of steps.slice(0, -1).reverse()) {
    const previous = history.undo(state())!;
    editor.restoreHistory(previous.text, previous.selection);
    expect(editor.text).toBe(expected);
  }
  expect(history.canUndo).toBe(false);
});
it('uses the current full-source structure and ignores prose and fenced pseudo-tables', () => {
  const { input } = mount('scratch');
  input.value = table.replaceAll('\r\n', '\n');
  input.setSelectionRange(input.value.indexOf('two'), input.value.indexOf('two'));
  const current = editor.text;
  expect(editor.cycleTableAlignment()).toBe(true);
  expect(editor.text).toBe(current.replace('----', ':----:'));
  const code = '```\n| a |\n| --- |\n```';
  for (const [source, at] of [[table, 1], [code, code.indexOf('a')]] as const) {
    editor.set(source, caret(at));
    expect(editor.cycleTableAlignment()).toBe(false);
    expect(editor.text).toBe(source);
  }
});

it('uses a collapsed DOM caret in a different cell from the saved caret', () => {
  const { preview } = mount(table, table.indexOf('two'));
  const first = preview.querySelector('th .markdown-leaf')!;
  window.getSelection()!.collapse(first.firstChild!, 1);
  expect(editor.cycleTableAlignment()).toBe(true);
  expect(editor.text).toBe(table.replace('| --- |', '| :---: |'));
});
it('accepts 32 nested groups and treats the middle of CRLF as the preceding line end', () => {
  const expr = '('.repeat(32) + '2+3' + ')'.repeat(32);
  const at = expr.length + 1;
  expect(evaluateMathAt(expr + '\r\nafter', at, at)).toEqual({
    start: expr.length, end: expr.length, insert: ' = 5', result: '5',
  });
});
it.each(['', '\n'])('subdues only the checked label with %j between list items', async gap => {
  const { input, preview } = mount('- [x] done\n' + gap + '  - [ ] child\n' + gap + '- [ ] open');
  const style = document.createElement('style');
  const { readFileSync } = await vi.importActual<{ readFileSync(path: string, encoding: 'utf8'): string }>('node:fs');
  style.textContent = readFileSync('src/editor/chrome.css', 'utf8');
  document.body.prepend(style);
  const label = (word: string) => preview.querySelector<HTMLElement>('[data-source="' + word + '"]')!;
  expect(getComputedStyle(label('done')).textDecoration).toBe('line-through');
  for (const other of ['child', 'open']) expect(getComputedStyle(label(other)).textDecoration).not.toBe('line-through');
  label('done').click();
  expect(input.value).toBe('done');
  expect(getComputedStyle(input.parentElement!).textDecoration).not.toBe('line-through');
});
it('preserves unary minus after a label in line-mode math while still stripping leading list markers', () => {
  const labeled = 'Balance: - 5 + 2';
  expect(evaluateMathAt(labeled, labeled.length, labeled.length)).toEqual({
    start: labeled.length, end: labeled.length, insert: ' = -3', result: '-3',
  });
  const bullet = '- 5 + 2';
  expect(evaluateMathAt(bullet, bullet.length, bullet.length)).toEqual({
    start: bullet.length, end: bullet.length, insert: ' = 7', result: '7',
  });
});
it('does not override explicit table header align attributes in base styles', async () => {
  const { readFileSync } = await vi.importActual<{ readFileSync(path: string, encoding: 'utf8'): string }>('node:fs');
  const css = readFileSync('src/style.css', 'utf8');
  expect(css).toContain('th:not([align])');
  expect(css).not.toMatch(/\.markdown-document\s+th\s*\{[^}]*text-align:\s*start/);
});
