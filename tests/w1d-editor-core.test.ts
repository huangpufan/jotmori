// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { MarkdownEditor } from '../src/markdown';

function open(source: string) {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('CSS', { supports: () => true });
  const input = document.createElement('textarea');
  document.body.append(input);
  const editor = new MarkdownEditor(input);
  editor.set(source, { start: 0, end: 0, direction: 'none' });
  const preview = input.closest<HTMLElement>('.markdown-document')!;
  const key = (target: HTMLElement, key: string) =>
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  function insert(value: string, inputType = 'insertText') {
    input.setRangeText(value, input.selectionStart, input.selectionEnd, 'end');
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType, data: value }));
  }
  return { input, editor, preview, key, insert };
}

afterEach(() => { document.body.replaceChildren(); vi.unstubAllGlobals(); });

it.each([
  ['# Title', 'h1'], ['- item', 'ul'], ['> quote', 'blockquote'],
  ['```ts\nx\n```', 'pre'], ['| A |\n|---|', 'table'],
])('keeps the original rendered block mounted on insertion before %s', (source, selector) => {
  const { editor, preview, key } = open(source);
  const block = preview.querySelector(selector)!;
  key(preview, 'x');
  expect(preview.contains(block)).toBe(true);
  expect(editor.text).toBe('x' + source);
});

it.each(['> ', '  '])('preserves the closing fence prefix %j on first input', prefix => {
  const opening = (prefix === '> ' ? '' : '- a\r\n\r\n') + prefix + '```ts\r\n';
  const source = opening + prefix + '```';
  const { preview, editor, insert } = open(source);
  preview.querySelector<HTMLElement>('pre code')!.click();
  expect(editor.text).toBe(source);
  insert('x');
  expect(editor.text).toBe(opening + prefix + 'x\r\n' + prefix + '```');
});

it.each([
  ['> ```js\n> a\n>b\n> ```', 'a\nb', '> '],
  ['- a\n\n  ```js\n  a\n    b\n  ```', 'a\n  b', '  '],
  ['  ```js\n  a\n    b\n  ```', 'a\n  b', '  '],
])('copies the current payload and continues the fence in %j', async (source, payload, continuation) => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const { preview, input, editor, insert } = open(source);
  const copy = preview.querySelector<HTMLButtonElement>('.code-copy')!;
  copy.click();
  await Promise.resolve();
  expect(writeText).toHaveBeenLastCalledWith(payload);
  preview.querySelector<HTMLElement>('pre code')!.click();
  input.setSelectionRange(input.value.indexOf('a') + 1, input.value.indexOf('a') + 1);
  insert('\n', 'insertLineBreak');
  insert('z');
  const at = source.indexOf('a', source.indexOf('```js') + 5) + 1;
  expect(editor.text).toBe(source.slice(0, at) + '\n' + continuation + 'z' + source.slice(at));
  copy.click();
  expect(writeText).toHaveBeenLastCalledWith(payload.replace('a', 'a\nz'));
});

it.each(['- ', '- [ ] ', '1. ', '> '])('exits the emptied %j leaf and keeps typing in context', marker => {
  const { preview, input, editor, key, insert } = open('# Keep\n\n' + marker + 'body');
  const leaf = preview.querySelector<HTMLElement>('.markdown-block:last-of-type .markdown-leaf')!;
  leaf.focus();
  key(leaf, 'Enter');
  input.select();
  insert('', 'deleteContentBackward');
  key(input, 'Enter');
  expect(editor.text).toBe('# Keep\n\n');
  expect(editor.currentMode).not.toBe('source');
  expect(preview.querySelector('h1')?.textContent).toBe('Keep');
  insert('next');
  expect(editor.text).toBe('# Keep\n\nnext');
});

it.each(['Process', 'Unidentified', 'compositionstart'])('activates the rendered selection for %s', event => {
  const { preview, input, editor, key, insert } = open('# Keep\n\nabcde');
  const text = preview.querySelector('p')!.firstChild!;
  window.getSelection()!.setBaseAndExtent(text, 4, text, 1);
  if (event === 'compositionstart') preview.dispatchEvent(new CompositionEvent(event, { bubbles: true }));
  else key(preview, event);
  expect(document.activeElement).toBe(input);
  expect(input.value.slice(input.selectionStart, input.selectionEnd)).toBe('bcd');
  insert('中', 'insertCompositionText');
  expect(editor.text).toBe('# Keep\n\na中e');
});

it.each(['\n', '\r\n'])('crosses multiline leaves at the adjacent line and column with %j', newline => {
  const body = ['```', 'first', 'last', '```', '', 'abcdef', 'tail'].join(newline);
  const { preview, input, editor, key } = open(body);
  input.scrollIntoView = () => {};
  preview.querySelector<HTMLElement>('pre code')!.click();
  input.setSelectionRange(input.value.length, input.value.length);
  key(input, 'ArrowDown');
  expect(input.selectionStart).toBe(4);
  input.setSelectionRange(0, 0);
  key(input, 'ArrowUp');
  expect(editor.getSelection().start).toBe(body.indexOf('last'));
});

it.each(['- ', '- [ ] ', '1. ', '> '])('can leave a reopened empty marker %j', marker => {
  const { input, editor, preview, key } = open('# Keep\n\n' + marker);
  const leaf = preview.querySelector<HTMLElement>('.markdown-block:last-of-type .markdown-leaf')!;
  key(leaf, 'Enter');
  key(input, 'Enter');
  expect(editor.text).toBe('# Keep\n\n');
  expect(editor.currentMode).not.toBe('source');
});

it.each([false, true])('commits once when composition ends on its original reading target (preedit %s)', preedit => {
  const { input, editor, preview, insert } = open('# Keep\n\nabcde');
  const text = preview.querySelector('p')!.firstChild!;
  window.getSelection()!.setBaseAndExtent(text, 1, text, 4);
  preview.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  if (preedit) insert('zhong', 'insertCompositionText');
  preview.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中' }));
  expect(document.activeElement).toBe(input);
  expect(editor.text).toBe('# Keep\n\na中e');
});

it('exits the only item in the note into a writable insertion field', () => {
  const { preview, input, editor, key, insert } = open('- body');
  const leaf = preview.querySelector<HTMLElement>('li .markdown-leaf')!;
  key(leaf, 'Enter');
  input.select();
  insert('', 'deleteContentBackward');
  key(input, 'Enter');
  expect(editor.currentMode).toBe('insertion');
  insert('next');
  expect(editor.text).toBe('next');
});

it('cancels a composition on a detached cross-block selection without changing source', () => {
  const original = '# 甲乙\r\n\r\n丙丁';
  const { preview, input, editor, insert } = open(original);
  const heading = preview.querySelector('h1')!;
  const paragraph = preview.querySelector('p')!;
  window.getSelection()!.setBaseAndExtent(paragraph.firstChild!, 1, heading.firstChild!, 1);
  heading.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  expect(input.value.slice(input.selectionStart, input.selectionEnd)).toBe('乙\n\n丙');
  insert('zhong', 'insertCompositionText');
  heading.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }));
  expect(editor.text).toBe(original);
  expect(editor.getSelection()).toEqual({ start: original.indexOf('乙'), end: original.indexOf('丁'), direction: 'backward' });
});
