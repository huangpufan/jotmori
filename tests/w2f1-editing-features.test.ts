// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { lineCommand } from '../src/editor/line-ops';
import { closeFence, wrapSelection } from '../src/editor/autopair';
import { insertTableRow, deleteTableRow, toggleAlignment } from '../src/editor/table-edit';
import { findAllMatches } from '../src/editor/find-replace';
import { MarkdownEditor } from '../src/markdown';

const sel = (start: number, end = start) => ({ start, end, direction: 'backward' as const });

it('moves adjacent list subtrees together and keeps the caret with its text', () => {
  const source = '- A\r\n  - child\r\n- 😀B\r\n  more';
  const at = source.indexOf('B');
  const moved = lineCommand(source, sel(at), 'up')!;
  expect(moved.text).toBe('- 😀B\r\n  more\r\n- A\r\n  - child');
  expect(moved.selection.start).toBe(moved.text.indexOf('B'));
  expect(lineCommand(moved.text, moved.selection, 'down')?.text).toBe(source);
});

it('duplicates and deletes EOF and interior lines without normalizing their neighbors', () => {
  expect(lineCommand('a\rb\r\nc', sel(5), 'duplicate')?.text).toBe('a\rb\r\nc\r\nc');
  expect(lineCommand('a\rb\r\nc', sel(2), 'delete')?.text).toBe('a\rc');
  expect(lineCommand('a\rb\r\nc', sel(5), 'delete')?.text).toBe('a\rb');
});
it('cycles tasks and toggles an existing ATX level', () => {
  let text = '  name';
  for (const line of ['  - [ ] name', '  - [x] name', '  - [ ] name']) {
    text = lineCommand(text, sel(text.length), 'task')!.text;
    expect(text).toBe(line);
  }
  expect(lineCommand('## name', sel(4), 2)?.text).toBe('name');
  expect(lineCommand('## name', sel(4), 6)?.text).toBe('###### name');
  expect(lineCommand('# name', sel(2), 0)?.text).toBe('name');
});
it.each([['`', '`'], ['*','*'], ['~','~'], ['(',')'], ['[',']'], ['"','"'], ['「','」'], ['（','）']])(
  'wraps UTF-16 range with %s and %s', (left, right) => {
    const result = wrapSelection('a😀z', sel(1,3), left)!;
    expect(result.text).toBe('a' + left + '😀' + right + 'z');
    expect(result.selection).toEqual(sel(2,4));
    expect(wrapSelection('abc', sel(1), left)).toBeNull();
  });
it.each([['> ', '> '], ['  ', '  '], ['- ', '  '], ['> - ', '>   ']])('continues fence prefix %j', (prefix, continuation) => {
  const opening = 'before\r\n' + prefix + '```ts';
  const result = closeFence(opening, sel(opening.length))!;
  expect(result.text).toBe(opening + '\r\n' + continuation + '\r\n' + continuation + '```');
  expect(result.selection.start).toBe(opening.length + 2 + continuation.length);
});
it('keeps escaped pipes, alignment padding and neighboring rows exact', () => {
  const source = '| a\\|b | c |\r\n| --- | :--- |\r\n| 1 | 2 |';
  const result = insertTableRow(source, source.lastIndexOf('1'), 2, 1)!;
  expect(result.text).toBe(source + '\r\n|  |  |');
  expect(result.selection.start).toBe(source.length + 7);
  expect(deleteTableRow(result.text, result.selection.start)?.text).toBe(source);
  const delimiter = source.indexOf('---');
  let changed = source;
  for (const marker of [':---', ':---:', '---:', '---']) {
    changed = toggleAlignment(changed, delimiter, 0)!.text;
    expect(changed).toBe(source.replace('---', marker));
  }
});
it('preserves unframed row style and surrounding prose', () => {
  const source = 'a | b\n--- | ---\n1 | 2\n\nafter';
  const row = insertTableRow(source, source.indexOf('1'), 2, 0)!;
  expect(row.text).toBe('a | b\n--- | ---\n1 | 2\n  |  \n\nafter');
});
it('supports literal, whole-word, invalid, and zero-width patterns', () => {
  expect(findAllMatches('A.a aab', 'a.', {})).toEqual([{ start: 0, end: 2 }]);
  expect(findAllMatches('cat cats dog', 'cat|dog', { regex: true, wholeWord: true })).toEqual([{start:0,end:3},{start:9,end:12}]);
  expect(findAllMatches('a', '[', { regex: true })).toEqual([]);
  expect(findAllMatches('😀x', '(?=.)', { regex: true })).toEqual([{start:0,end:0},{start:2,end:2}]);
});

afterEach(() => { document.body.replaceChildren(); vi.unstubAllGlobals(); });

function mount(text: string) {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('CSS', { supports: () => true });
  const input = document.createElement('textarea');
  document.body.append(input);
  const editor = new MarkdownEditor(input);
  editor.set(text, sel(0));
  const preview = input.closest<HTMLElement>('.markdown-document')!;
  const events: string[] = [];
  for (const event of ['beforeinput','input']) input.addEventListener(event, () => events.push(event));
  const key = (target: Element, key: string, init: KeyboardEventInit = {}) =>
    target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, ...init }));
  return { editor, preview, input, key, events };
}

it.each(['| A | B |\r\n| --- | --- |', 'A | B\r\n--- | ---'])('navigates from header-only table %j, appends and edits the chosen cell', text => {
  const { editor, preview, input, key, events } = mount(text);
  preview.querySelector<HTMLElement>('th .markdown-leaf')!.click();
  key(input, 'Tab');
  expect(input.value).toBe('B');
  key(input, 'Tab', {shiftKey:true});
  expect(input.value).toBe('A');
  key(input, 'Tab');
  expect(events).toEqual([]);
  key(input, 'Enter', { ctrlKey: true });
  expect(editor.currentMode).toBe('local');
  expect(input.closest('td')?.cellIndex).toBe(1);
  expect(events).toEqual(['beforeinput','input']);
  key(input, 'Enter', { altKey: true });
  key(input, 'Escape');
  expect(preview.querySelectorAll('td')[1].innerHTML).toContain('<br>');
  expect(preview.querySelectorAll('td')[0].querySelector('br')).toBeNull();
});

it('materializes the separators and a break in a missing cell in one input', () => {
  const original = 'A | B | C\n--- | --- | ---\n| 1 |';
  const { input, editor, preview, key, events } = mount(original);
  preview.querySelectorAll<HTMLElement>('td .markdown-leaf')[2].click();
  key(input, 'Enter', { altKey: true });
  expect(editor.text).toBe(original.slice(0,-1) + '| | <br> |');
  expect(events).toEqual(['beforeinput','input']);
});
it('indents and outdents two quoted code lines and continues the physical indentation', () => {
  const original = '> ```ts\r\n>   one\r\n>   two\r\n> ```';
  const { editor, input, preview, key } = mount(original);
  preview.querySelector<HTMLElement>('code')!.click();
  input.select(); key(input, 'Tab');
  expect(editor.text).toBe(original.replace('  one','    one').replace('  two','    two'));
  key(input, 'Tab', {shiftKey:true});
  expect(editor.text).toBe(original);
  input.setSelectionRange(input.value.length, input.value.length);
  key(input, 'Enter');
  expect(editor.text).toBe(original.replace('two', 'two\r\n>   '));
});
it('editing the second fence info preserves its container, padding, and first fence', () => {
  const text = '```js\r\nx\r\n```\r\n\r\n> ~~~  ts extra  \r\n> x\r\n> ~~~';
  const {editor,preview,key,events} = mount(text);
  const pre = preview.querySelectorAll('pre')[1];
  pre.dispatchEvent(new Event('pointerenter'));
  pre.querySelector<HTMLButtonElement>('.code-language')!.click();
  const field = pre.querySelector<HTMLInputElement>('input.code-language')!;
  expect(field.value).toBe('ts extra');
  field.value = 'rust metadata';
  key(field, 'Enter', {isComposing:true});
  expect(events).toEqual([]);
  key(field, 'Enter');
  expect(editor.text).toBe(text.replace('ts extra','rust metadata'));
  expect(events).toEqual(['beforeinput','input']);
  expect(editor.currentMode).toBe('reading');
});
it.each(['NOTE','TIP','IMPORTANT','WARNING','CAUTION'])('decorates only a leading %s callout', kind => {
  const raw = '> [!' + kind + ']\n> body\n\n> before\n> [!NOTE]';
  const {editor, preview, input} = mount(raw);
  const [first, second] = preview.querySelectorAll('blockquote');
  expect(first.dataset.callout).toBe(kind.toLowerCase());
  expect(second.dataset.callout).toBeUndefined();
  first.querySelector<HTMLElement>('.markdown-leaf')!.click();
  expect(input.value).toContain('[!' + kind + ']');
  expect(editor.text).toBe(raw);
});
it('formats a backward reading selection and guards both IME signals', () => {
  const {editor, preview, input, key, events} = mount('# title\r\n\r\nwords');
  const paragraph = preview.querySelector('p')!, node = paragraph.firstChild!;
  window.getSelection()!.setBaseAndExtent(node, 5, node, 0);
  key(paragraph, 'b', {ctrlKey:true});
  expect(editor.text).toBe('# title\r\n\r\n**words**');
  expect(input.value.slice(input.selectionStart,input.selectionEnd)).toBe('words');
  key(input, '(', {isComposing:true});
  input.dispatchEvent(new CompositionEvent('compositionstart'));
  key(input, '「'); key(input, 'Enter', {ctrlKey:true});
  expect(events).toEqual(['beforeinput','input']);
  input.dispatchEvent(new CompositionEvent('compositionend'));
  key(input, '「');
  expect(editor.text).toBe('# title\r\n\r\n**「words」**');
});

it('recognizes a later closing fence and leaves existing fenced literals alone', () => {
  const raw = '> ```ts\r\n> existing\r\n> ```';
  expect(closeFence(raw, sel(7))?.text).toBe('> ```ts\r\n> \r\n> existing\r\n> ```');
  expect(closeFence(raw, sel(raw.length))).toBeNull();
  const literal = '~~~~\n```ts';
  expect(closeFence(literal, sel(literal.length))).toBeNull();
  expect(closeFence('    ```', sel(7))).toBeNull();
});

it.each(['local','source'])('handles all line shortcuts in %s mode and honors cancelled beforeinput', mode => {
  const {editor, preview, input, key, events} = mount('# title\r\n\r\nbody');
  if (mode === 'source') editor.toggleSourceMode();
  else preview.querySelector<HTMLElement>('p')!.click();
  input.setSelectionRange(input.value.length,input.value.length);
  const prefix = '# title\r\n\r\n';
  for (const expected of ['- [ ] body', '- [x] body', '- [ ] body']) {
    key(input, 'Enter', {ctrlKey:true});
    expect(editor.text).toBe(prefix + expected);
  }
  key(input, '3', {ctrlKey:true});
  expect(editor.text).toBe(prefix + '### - [ ] body');
  key(input, '0', {ctrlKey:true});
  expect(editor.text).toBe(prefix + '- [ ] body');
  key(input, 'ArrowDown', {altKey:true,shiftKey:true});
  expect(editor.text).toBe(prefix + '- [ ] body\r\n- [ ] body');
  key(input, 'K', {ctrlKey:true,shiftKey:true});
  expect(editor.text).toBe(prefix + '- [ ] body');
  const before = editor.text;
  input.addEventListener('beforeinput', e => e.preventDefault(), {once:true});
  key(input, 'ArrowUp', {altKey:true});
  expect(editor.text).toBe(before);
  expect(events).toEqual([...Array(7).fill(['beforeinput','input']).flat(), 'beforeinput']);
});
it('indents up to an exclusive CRLF boundary without touching the next code line', () => {
  const {input, editor, preview, key} = mount('```\r\none\r\ntwo\r\n```');
  preview.querySelector<HTMLElement>('code')!.click();
  input.setSelectionRange(0, 4);
  key(input, 'Tab');
  expect(editor.text).toBe('```\r\n  one\r\ntwo\r\n```');
});
it('deletes the middle body row with its CRLF and preserves asymmetric framing on insert', () => {
  const raw = 'a | b |\r\n--- | --- |\r\nfirst | row |\r\nlast | row |\n\nafter';
  expect(deleteTableRow(raw, raw.indexOf('first'))?.text).toBe(raw.replace('first | row |\r\n',''));
  expect(insertTableRow(raw, raw.indexOf('first'), 2)?.text).toBe(raw.replace('last', '  |  |\r\nlast'));
  expect(toggleAlignment(raw, raw.indexOf('---'), 3)).toBeNull();
  expect(toggleAlignment(raw, raw.indexOf('first'), 0)).toBeNull();
});

it('wraps committed text-service input once, including a veto from beforeinput', () => {
  const {editor, input, events} = mount('a😀z');
  input.setSelectionRange(1,3,'backward');
  const insert = () => input.dispatchEvent(new InputEvent('beforeinput', {
    data:'（', inputType:'insertText', bubbles:true, cancelable:true,
  }));
  input.addEventListener('beforeinput', e => e.preventDefault(), {once:true});
  expect(insert()).toBe(false);
  expect(editor.text).toBe('a😀z');
  expect(insert()).toBe(false);
  expect(editor.text).toBe('a（😀）z');
  expect(events).toEqual(['beforeinput','beforeinput','input']);
});

it('moves loose siblings across their original blank separators', () => {
  const a = '- first\r\n\r\n  continuation', b = '- second\n  - child';
  const separator = '\r\n\n';
  const original = a + separator + b;
  const expected = b + separator + a;
  expect(lineCommand(original, sel(original.indexOf('second')), 'up')?.text).toBe(expected);
  expect(lineCommand(original, sel(3), 'down')?.text).toBe(expected);
});
it('preserves table headers and alignment delimiters when deleting rows', () => {
  const text = '| A | B |\n| --- | ---: |\n| 1 | 2 |';
  expect(deleteTableRow(text, text.indexOf('A'))).toBeNull();
  expect(deleteTableRow(text, text.indexOf('---'))).toBeNull();
});
it('replaces regex matches with literal replacement text and advances through zero-width UTF-16 results', () => {
  const {editor, events} = mount('😀cat cats CAT');
  expect(editor.replaceAllMatches('cat', '$1', { regex:true, wholeWord:true })).toBe(2);
  expect(editor.text).toBe('😀$1 cats $1');
  expect(editor.replaceAllMatches('(?=😀|$)', '|', {regex:true})).toBe(2);
  expect(editor.text).toBe('|😀$1 cats $1|');
  expect(editor.replaceAllMatches('(', 'x', {regex:true})).toBe(0);
  expect(events).toEqual(['beforeinput','input','beforeinput','input']);
});

it('matches standalone CJK, Devanagari and Latin words in whole-word Find and Replace All', () => {
  const { editor } = mount('完成 计划 完成计划完成 cat catalog कि क');
  expect(findAllMatches(editor.text, '计划', { wholeWord: true })).toEqual([{ start: 3, end: 5 }]);
  expect(findAllMatches(editor.text, 'cat', { wholeWord: true })).toEqual([{ start: 13, end: 16 }]);
  expect(findAllMatches(editor.text, 'क', { wholeWord: true })).toEqual([{ start: 28, end: 29 }]);
  expect(editor.replaceAllMatches('计划', '方案', { wholeWord: true })).toBe(1);
  expect(editor.text).toBe('完成 方案 完成计划完成 cat catalog कि क');
});

it('accepts printable AltGr input as first keystroke in reading mode', () => {
  const { editor } = mount('# xy');
  editor.set('# xy', { start: 2, end: 2, direction: 'none' });
  const doc = document.querySelector<HTMLElement>('.markdown-document')!;
  const event = new KeyboardEvent('keydown', {
    key: '@', ctrlKey: true, altKey: true, cancelable: true, bubbles: true,
    modifierAltGraph: true,
  });
  doc.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(editor.text).toBe('# @xy');
});

it('targets live DOM reading selection in getActiveSelection', () => {
  const { editor } = mount('# Title\n\nsecond paragraph');
  editor.set('# Title\n\nsecond paragraph', { start: 2, end: 2, direction: 'none' });
  const paragraphs = document.querySelectorAll('.markdown-document p');
  const textNode = paragraphs[0].firstChild!;
  const range = document.createRange();
  range.setStart(textNode, 0);
  range.setEnd(textNode, 6);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  expect(editor.getActiveSelection()).toEqual({ start: 9, end: 15, direction: 'forward' });
  sel.removeAllRanges();
});
