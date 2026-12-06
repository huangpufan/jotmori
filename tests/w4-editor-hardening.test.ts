// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { Lexer } from 'marked';
import { MarkdownEditor } from '../src/markdown';
import { EditHistory, type EditorState, type Selection } from '../src/history';
import { lineCommand } from '../src/editor/line-ops';
import { localReferences } from '../src/editor/wikilink';
import { bindSlash } from '../src/editor/slash-menu';
import { createI18n } from '../src/i18n';

const sel = (start: number, end = start, direction: Selection['direction'] = 'none') => ({ start, end, direction });
const key = (el: Element, key: string, init: KeyboardEventInit = {}) =>
  el.dispatchEvent(new KeyboardEvent('keydown', { key, ...init, bubbles: true, cancelable: true }));
const ime = (el: Element, type: string, data = '') =>
  el.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));
function paste(el: Element, text: string) {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { types: ['text/plain'], files: [], getData: () => text } });
  if (el.dispatchEvent(event) && el instanceof HTMLTextAreaElement) insert(el, text, 'insertFromPaste');
}
function insert(input: HTMLTextAreaElement, data: string, inputType: string) {
  if (!input.dispatchEvent(new InputEvent('beforeinput', { inputType, data, bubbles: true, cancelable: true }))) return;
  input.setRangeText(data, input.selectionStart, input.selectionEnd, 'end');
  input.dispatchEvent(new InputEvent('input', { inputType, data, bubbles: true }));
}
function mount(source: string, selection = sel(0)) {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('CSS', { supports: () => true });
  const host = document.createElement('div'), input = document.createElement('textarea');
  input.scrollIntoView = () => {};
  host.className = 'writing';
  document.body.append(host);
  host.append(input);
  const editor = new MarkdownEditor(input);
  editor.set(source, selection);
  const preview = input.closest<HTMLElement>('.markdown-document')!;
  const history = new EditHistory();
  const state = () => ({ text: editor.text, selection: editor.getSelection() });
  let before: EditorState;
  let composition: EditorState | undefined;
  input.addEventListener('compositionstart', () => { composition = state(); });
  input.addEventListener('compositionend', () => {
    if (composition) history.record(composition, state(), 'insertCompositionText');
    composition = undefined;
  });
  input.addEventListener('beforeinput', () => { before = state(); });
  input.addEventListener('input', event => {
    if (!composition) history.record(before, state(), (event as InputEvent).inputType);
  });
  const undo = () => {
    expect(history.entryCount).toBe(1);
    const previous = history.undo(state())!;
    editor.restoreHistory(previous.text, previous.selection);
    expect(editor.text).toBe(source);
    expect(history.canUndo).toBe(false);
    return previous.selection;
  };
  return { editor, input, preview, undo };
}
afterEach(() => {
  document.body.replaceChildren();
  window.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const paragraphs = '# alpha\r\n\r\nbeta';
it.each(['leaf', 'root', 'selection'] as const)('uses the %s paste destination with one undo', destination => {
  const cached = sel(3, 5, 'backward');
  const { editor, preview, undo } = mount(paragraphs, cached);
  const leaf = preview.querySelector('p')!;
  (destination === 'root' ? preview : leaf).focus();
  if (destination === 'selection') window.getSelection()!.setBaseAndExtent(leaf.firstChild!, 3, leaf.firstChild!, 1);
  const start = paragraphs.indexOf('beta');
  const range = destination === 'leaf' ? sel(start) : destination === 'root' ? cached : sel(start + 1, start + 3, 'backward');
  paste(preview, '中');
  expect(editor.text).toBe(paragraphs.slice(0, range.start) + '中' + paragraphs.slice(range.end));
  expect(undo()).toEqual(range);
});
it.each(['backward', 'forward'] as const)('switches a %s cross-block reading selection into source', direction => {
  const { editor, preview } = mount(paragraphs, sel(2));
  const a = preview.querySelector('h1')!.firstChild!, b = preview.querySelector('p')!.firstChild!;
  const selection = window.getSelection()!;
  if (direction === 'backward') selection.setBaseAndExtent(b, 2, a, 1);
  else selection.setBaseAndExtent(a, 1, b, 2);
  editor.toggleSourceMode();
  expect(editor.text).toBe(paragraphs);
  expect(editor.getSelection()).toEqual(sel(3, paragraphs.indexOf('beta') + 2, direction));
});
it('uses the focused leaf start even when the cached caret is further inside that leaf', () => {
  const { editor, preview, undo } = mount(paragraphs, sel(paragraphs.length));
  const leaf = preview.querySelector('p')!;
  leaf.focus();
  key(leaf, 'x');
  expect(editor.text).toBe(paragraphs.replace('beta', 'xbeta'));
  undo();
});
it.each(['rebind', 'destroy', 'field end'] as const)('ignores a stale reading composition after %s', action => {
  const { editor, input, preview } = mount(paragraphs);
  const target = preview.querySelector('p')!;
  target.focus();
  ime(target, 'compositionstart');
  if (action === 'rebind') editor.set('# second', sel(2));
  if (action === 'destroy') editor.destroy();
  if (action === 'field end') ime(input, 'compositionend');
  const before = editor.text;
  const changes = vi.fn();
  input.addEventListener('input', changes);
  ime(target, 'compositionend', '旧');
  expect(editor.text).toBe(before);
  expect(changes).not.toHaveBeenCalled();
  if (action === 'rebind') {
    key(preview, '新');
    expect(editor.text).toBe('# 新second');
  }
});

it.each(['', '> '])('moves a %j list with lazy text, nested items and mixed separators in one edit', quote => {
  const item = quote + '- parent\r\n' + quote + 'continued\n' + quote + '  - kid';
  const next = quote + '- next\r' + quote + 'also lazy';
  const gap = '\r\n' + quote + '\n';
  const source = item + gap + next;
  const { editor, input, undo } = mount(source, sel(source.indexOf('parent')));
  editor.toggleSourceMode();
  key(input, 'ArrowDown', { altKey: true });
  expect(editor.text).toBe(next + gap + item);
  const moved = editor.getSelection();
  expect(moved.start).toBe(editor.text.indexOf('parent'));
  expect(lineCommand(editor.text, moved, 'up')?.text).toBe(source);
  undo();
  expect(lineCommand(source, sel(source.indexOf('next')), 'up')?.text).toBe(next + gap + item);
});

it.each(['~~~js', '> ~~~js', '# intro\r\n\r\n> ~~~js'])('opens and leaves %j byte-exact, then creates its body in one edit', source => {
  for (const method of ['typing', 'reading paste', 'local paste', 'IME']) {
    const { editor, preview, input, undo } = mount(source, sel(source.length));
    const code = preview.querySelector<HTMLElement>('pre code')!;
    code.click();
    expect(input.value).toBe('');
    key(input, 'Escape');
    expect(editor.text).toBe(source);
    const leaf = preview.querySelector<HTMLElement>('pre code')!;
    leaf.focus();
    if (method === 'reading paste') paste(leaf, 'x');
    if (method === 'typing') key(leaf, 'x');
    if (method === 'local paste') { key(leaf, 'Enter'); paste(input, 'x'); }
    if (method === 'IME') { ime(leaf, 'compositionstart'); ime(leaf, 'compositionend', 'x'); }
    const expected = source + (source.includes('\r') ? '\r\n' : '\n') + (source.includes('>') ? '> ' : '') + 'x';
    expect(editor.text, method).toBe(expected);
    expect(editor.getSelection().end, method).toBe(expected.length);
    undo();
    editor.destroy();
  }
});

it.each(['local', 'source', 'reading'])('pastes literal URLs into %s code selections', mode => {
  for (const source of ['~~~js\r\nabc\r\n~~~', '    abc']) {
    const { editor, input, preview, undo } = mount(source);
    const at = source.indexOf('abc'), code = preview.querySelector<HTMLElement>('code')!;
    if (mode === 'reading') window.getSelection()!.setBaseAndExtent(code.firstChild!, 3, code.firstChild!, 0);
    else {
      if (mode === 'source') editor.toggleSourceMode(); else code.click();
      editor.focus(sel(at, at + 3, 'backward'));
    }
    paste(mode === 'reading' ? code : input, 'https://example.org');
    expect(editor.text).toBe(source.replace('abc', 'https://example.org'));
    undo();
    editor.destroy();
  }
});
it.each([
  ['> - [x] done', 12, '> - [x] done\r\n> - [ ] '],
  ['> - [ ] item', 10, '> - [ ] it\r\n> - [ ] em'],
  ['> - [ ] ', 8, '> '],
])('continues or exits quoted task %s', (line, at, expected) => {
  const head = '> [!NOTE]\r\n';
  const { editor, preview, input, undo } = mount(head + line);
  const leaf = preview.querySelector<HTMLElement>('li .markdown-leaf')!;
  leaf.click();
  editor.focus(sel(head.length + at));
  key(input, 'Enter');
  expect(editor.text).toBe(head + expected);
  undo();
});
it.each(['a`b', '`a', 'b``', 'a```b', ' both ', '   '])('toggles inline code around %j twice', payload => {
  const source = 'prefix ' + payload + ' suffix', range = sel(7, 7 + payload.length, 'backward');
  const { editor, input } = mount(source, range);
  if (editor.currentMode === 'reading') editor.toggleSourceMode();
  key(input, 'e', { ctrlKey: true });
  const markup = editor.text.slice(7, -7);
  const ticks = Math.max(0, ...(payload.match(/`+/g) ?? []).map(run => run.length)) + 1;
  expect(markup.match(/^`+/)?.[0].length).toBe(ticks);
  // CommonMark retains every space when the entire body is whitespace.
  expect(Lexer.lexInline(markup)[0]).toMatchObject({ type: 'codespan', text: /^ +$/.test(payload) ? ' ' + payload + ' ' : payload });
  key(input, 'e', { ctrlKey: true });
  expect(editor.text).toBe(source);
  expect(editor.getSelection()).toEqual(range);
});
it('advances past the displaced zero-width match after replacing once', () => {
  const { editor } = mount('a a');
  editor.find.search('(?=a)', { regex: true });
  expect(editor.find.replace('X')).toBe(true);
  expect(editor.find.matches[editor.find.index]).toEqual({ start: 3, end: 3 });
  expect(editor.find.replace('X')).toBe(true);
  expect(editor.text).toBe('Xa Xa');
});
it('stops replacing when the only remaining zero-width match is the one just displaced', () => {
  const { editor } = mount('a');
  editor.find.search('(?=a)', { regex: true });
  expect(editor.find.replace('X')).toBe(true);
  expect(editor.find.replace('X')).toBe(false);
  expect(editor.text).toBe('Xa');
});
it('collects formatted tags while filtering escaped and literal syntax', () => {
  const source = '**#bold** *#em* ~~#strike~~ \\#escape [#label](https://example.org/#url) `#code`\n\n~~~\n#hidden\n~~~';
  expect(localReferences(source)).toEqual(['bold', 'em', 'strike'].map(value => ({ kind: 'tag', value })));
});
it('checks literal fallback both when offering and when accepting a slash command', () => {
  const { input, editor } = mount('/');
  const abort = new AbortController();
  bindSlash(input, editor, createI18n('en-US'), () => true, abort.signal);
  const menu = document.querySelector<HTMLElement>('#jot-slash')!;
  editor.focus(sel(1));
  const notify = () => input.dispatchEvent(new InputEvent('input', { data: '/', inputType: 'insertText' }));
  // The slash already exists; send the beforeinput boundary the host would see.
  input.dispatchEvent(new InputEvent('beforeinput', { data: '/', inputType: 'insertText' }));
  notify();
  expect(menu.hidden).toBe(false);
  const refused = '/\n' + '>'.repeat(33) + ' x';
  editor.set(refused, sel(1));
  (menu.firstChild as HTMLElement).click();
  expect(editor.text).toBe(refused);
  notify();
  expect(menu.hidden).toBe(true);
  abort.abort();
});
it('keeps editor control identities unique alongside safe anchors, classes and tasks', () => {
  const source = '<span id="jot-slash-0" name="JOT-slash" class="label code-language">a</span>\n\n' +
    '<a href="#section" id="section">link</a>\n\n- [x] done\n\n~~~js\nx\n~~~';
  const { preview } = mount(source);
  const label = preview.querySelector('.label')!;
  expect(label.getAttributeNames()).toEqual(['class']);
  expect(label.className).toBe('label');
  expect(preview.querySelector('#section')?.getAttribute('href')).toBe('#section');
  expect(preview.querySelector('input:disabled:checked')).toBeTruthy();
  preview.querySelector('pre')!.dispatchEvent(new Event('pointerenter'));
  expect(preview.querySelectorAll('.code-language')).toHaveLength(1);
  expect(preview.querySelector('.code-language')?.tagName).toBe('BUTTON');
});
it.each(['(a+)+$', '(a|aa)+$', '^([a-z]+)*$', '(.*a){20}$', '(ab|abc)+$', 'a+a+a+a+b', '.*.*.*.*x'])(
  'evaluates adversarial regex %s in bounded linear time without hanging', pattern => {
    const adversarial = 'a'.repeat(10_000) + '!';
    const { editor } = mount(adversarial);
    const start = performance.now();
    expect(editor.find.search(pattern, { regex: true })).toEqual([]);
    expect(performance.now() - start).toBeLessThan(200);
    expect(editor.find.invalid).toBe(false);
    expect(editor.find.replaceAll('X')).toBe(0);
    expect(editor.text).toBe(adversarial);
  },
);
it.each(['(\\w+)\\1+', 'a{1000}', '(?=a+)a', '(?<=a+)b', '(){999999999}', '(?:){999999999}', '(?:|a)?', '(a??)?', '(?:a*?){0,1}', '(a?){0,2}', '(a??){1,2}', '(?:|a){1,3}', '(a*)*'])(
  'rejects non-regular, oversized, or nullable-repetition regex %s cleanly', pattern => {
    const start = performance.now();
    const { editor } = mount('aaa b');
    expect(editor.find.search(pattern, { regex: true })).toEqual([]);
    expect(performance.now() - start).toBeLessThan(100);
    expect(editor.find.invalid).toBe(true);
    expect(editor.find.replaceAll('X')).toBe(0);
    expect(editor.text).toBe('aaa b');
  },
);
it('matches JS RegExp semantics for Unicode iu boundaries, escaped surrogates, and lookarounds', () => {
  const { editor } = mount('aKa K 😀');
  expect(editor.find.search('\\bK\\b', { regex: true })).toEqual([{ start: 4, end: 5 }]);
  expect(editor.find.search('\\uD83D\\uDE00', { regex: true })).toEqual([{ start: 6, end: 8 }]);
  const cases: [string, string, boolean][] = [
    ['cat cats dog', 'cat|dog', false],
    ['ab ac ad', 'a[bc]', false],
    ['foo bar baz', '\\b\\w{3}\\b', false],
    ['aaab', 'a+?b', false],
    ['aKa K', '\\bK\\b', false],
    ['aKa K', '\\bK\\b', true],
    ['😀x😀', '\\uD83D\\uDE00', false],
    ['a1 b2', '(?<=a)\\d', false],
    ['a1 b2', '(?<!a)\\d', false],
    ['a b', '(?=a)a', false],
    ['a b', '(?!a)[ab]', false],
  ];
  for (const [text, pattern, caseSensitive] of cases) {
    const { editor: ed } = mount(text);
    const got = ed.find.search(pattern, { regex: true, caseSensitive });
    expect(ed.find.invalid, pattern).toBe(false);
    const re = new RegExp(pattern, caseSensitive ? 'gu' : 'giu');
    const want: { start: number; end: number }[] = [];
    for (let m; (m = re.exec(text)); ) {
      want.push({ start: m.index, end: m.index + m[0].length });
      if (!m[0].length) {
        const cp = text.codePointAt(re.lastIndex);
        if (cp === undefined) break;
        re.lastIndex += cp > 0xffff ? 2 : 1;
      }
    }
    expect(got, pattern).toEqual(want);
  }
});
it('truncates over-budget regex search and replaceAll without mutating the document', () => {
  const { editor } = mount('aaa');
  const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValueOnce(10).mockReturnValue(52);
  expect(editor.find.search('a', { regex: true })).toHaveLength(1);
  expect(editor.find.truncated).toBe(true);
  clock.mockReset().mockReturnValueOnce(0).mockReturnValue(60);
  expect(editor.find.replaceAll('b')).toBe(0);
  expect(editor.text).toBe('aaa');
  clock.mockClear();
  expect(editor.find.search('a', { caseSensitive: true })).toHaveLength(3);
  expect(clock).not.toHaveBeenCalled();
});
it('unwraps multiline inline code without collapsing line endings', () => {
  const source = '`hello\nworld`';
  const { editor, input } = mount(source, sel(0, source.length));
  if (editor.currentMode === 'reading') editor.toggleSourceMode();
  key(input, 'e', { ctrlKey: true });
  expect(editor.text).toBe('hello\nworld');
});
it.each([
  ['use `code` here', 'use `https://example.org/docs` here'],
  ['use **`code`** here', 'use **`https://example.org/docs`** here'],
  ['use `first\ncode\nlast` here', 'use `first\nhttps://example.org/docs\nlast` here'],
])('pastes a literal URL inside inline code %j instead of wrapping a Markdown link', (source, expected) => {
  const start = source.indexOf('code');
  const { editor, input } = mount(source, sel(start, start + 4));
  if (editor.currentMode === 'reading') editor.toggleSourceMode();
  paste(input, 'https://example.org/docs');
  expect(editor.text).toBe(expected);
});
it('prefixes every line when pasting multiline text into empty and existing quoted fences', () => {
  const { editor, preview, input, undo } = mount('> ~~~js');
  preview.querySelector<HTMLElement>('pre')!.click();
  paste(input, 'one\ntwo');
  expect(editor.text).toBe('> ~~~js\n> one\n> two');
  const tokens = Lexer.lex(editor.text);
  expect(tokens).toHaveLength(1);
  expect(tokens[0]).toMatchObject({ type: 'blockquote', tokens: [{ type: 'code', lang: 'js', text: 'one\ntwo' }] });
  undo();
  expect(editor.text).toBe('> ~~~js');
  const existing = mount('> ~~~js\n> old\n> ~~~');
  existing.preview.querySelector<HTMLElement>('pre')!.click();
  existing.input.setSelectionRange(existing.input.value.length, existing.input.value.length);
  paste(existing.input, 'one\ntwo');
  expect(existing.editor.text).toBe('> ~~~js\n> oldone\n> two\n> ~~~');
  existing.undo();
  expect(existing.editor.text).toBe('> ~~~js\n> old\n> ~~~');
});
