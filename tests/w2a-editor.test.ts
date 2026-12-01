// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { marked } from 'marked';
import { blockPaste, indentList, insertLink, smartEnter, toggleFormat, unwrapPrefix, type InlineFormat } from '../src/editor/ergonomics';
import { FindReplaceController, findAllMatches } from '../src/editor/find-replace';
import { isSafeExternalUrl } from '../src/editor/links';
import { toggleTask } from '../src/editor/task-toggle';
import { MarkdownEditor } from '../src/markdown';
import { FindHighlights } from '../src/editor/find-highlights';
import type { Selection } from '../src/history';

const sel = (start: number, end = start, direction: Selection['direction'] = 'none'): Selection => ({ start, end, direction });

describe('writing commands in source coordinates', () => {
  it.each([
    ['- foo', '- foo\n- '], ['  * foo', '  * foo\n  * '],
    ['* [X] done', '* [X] done\n* [ ] '], ['- [ ] todo', '- [ ] todo\n- [ ] '],
    ['9. ordered', '9. ordered\n10. '], ['  2) item', '  2) item\n  3) '],
    ['> > inner', '> > inner\n> > '], ['1. first\r\n2. last', '1. first\r\n2. last\r\n3. '],
    ...['- ', '  * ', '+ [x] ', '12) ', '> > '].map(x => [x, '']),
  ])('Enter on %j', (before, after) => {
    expect(smartEnter(before, sel(before.length))).toMatchObject({ text: after, selection: sel(after.length) });
  });
  it.each(['~~~md\n- code', '````js\n```\n- code', '- item\n  ```txt\n  - code'])('keeps a fenced list literal in %j', text => {
    expect(smartEnter(text, sel(text.length))).toBeNull();
    expect(indentList(text, sel(text.length))).toBeNull();
  });
  it('resumes after a closed fence', () => {
    const text = '```\n- code\n```\n- item';
    expect(smartEnter(text, sel(text.length))?.text).toBe(text + '\n- ');
  });
  it('replaces a selection mid-item, retaining the suffix', () => {
    expect(smartEnter('- abcd', sel(3, 5))).toMatchObject({ text: '- a\n- d', selection: sel(6) });
  });
  it('indents exactly the selected list lines and retains a backward selection', () => {
    const text = 'A\r\n- 😀\r\n1) b\r\n+ c';
    const selection = sel(5, text.indexOf('+'), 'backward');
    const result = indentList(text, selection)!;
    expect(result).toMatchObject({ text: 'A\r\n  - 😀\r\n  1) b\r\n+ c', selection: sel(7, selection.end + 4, 'backward') });
    expect(indentList(result.text, result.selection, true)).toMatchObject({ text, selection });
  });
  it('dedents a tab or a single space and keeps unrelated Tab native', () => {
    const nested = '- parent\n\t- text';
    expect(indentList(nested, sel(nested.length), true)?.text).toBe('- parent\n- text');
    expect(indentList(' - a', sel(0), true)).toMatchObject({ text: '- a', selection: sel(0) });
    expect(indentList('- a', sel(2), true)).toBeNull();
    expect(indentList('paragraph', sel(1))).toBeNull();
    expect(indentList('- a\ntext', sel(0, 8))).toBeNull();
  });
  it.each([
    ['1. parent', '2. child', '   1. child', '2. child'],
    ['10) parent', '- child', '    - child', '- child'],
    ['- parent', '10) child', '  1) child', '1) child'],
    ['- [x] parent', '- child', '  - child', '- child'],
    ['1. parent', '2. [ ] task', '   2. [ ] task', '2. [ ] task'],
    ['  9. parent\r\n     continuation', '  10. child', '     1. child', '  10. child'],
  ])('nests at the content column of %j and restores the caret', (parent, child, nested, sibling) => {
    const text = parent + '\r\n' + child;
    const selection = sel(text.length - 2);
    const next = indentList(text, selection)!;
    expect(next).toMatchObject({ text: parent + '\r\n' + nested, selection: sel(selection.start + nested.length - child.length) });
    expect(indentList(next.text, next.selection, true)).toMatchObject({
      text: parent + '\r\n' + sibling, selection: sel(selection.start + sibling.length - child.length),
    });
  });
  it.each(['## ', '- ', '* [X] ', '  10) ', '> '])('unwraps the hidden prefix %j at the caret', prefix => {
    const before = '前\r\n\r\n';
    expect(unwrapPrefix(before + prefix + '正文', before.length + prefix.length)).toMatchObject({
      text: before + '正文', selection: sel(before.length),
    });
    expect(unwrapPrefix(before + '正文', before.length)).toBeNull();
  });
  it('separates pasted blocks only where needed and leaves plain clipboard text native', () => {
    const blocks = '## 标题\n\n- item';
    expect(blockPaste('左右', sel(1), blocks)).toBe('\n\n' + blocks + '\n\n');
    expect(blockPaste('左\r\n右', sel(3), '\n' + blocks + '\n\n')).toBe('\n' + blocks + '\n\n');
    expect(blockPaste('左右', sel(1), 'plain\n\nprose')).toBeNull();
    expect(blockPaste('```\n左右\n```', sel(5), blocks)).toBeNull();
  });
  it.each([['1.', '2.'], ['10)', '11)']])('nests an ordered item under %s and resumes sibling numbering', (parent, sibling) => {
    const text = parent + ' 上项\n' + sibling + ' 甲中乙';
    const next = indentList(text, sel(text.indexOf('乙')))!;
    expect(next.text).toBe(parent + ' 上项\n' + ' '.repeat(parent.length + 1) + '1' + sibling.slice(-1) + ' 甲中乙');
    expect(marked.lexer(next.text)[0]).toMatchObject({
      type: 'list', ordered: true, items: [{ tokens: [{ type: 'text', text: '上项' }, {
        type: 'list', ordered: true, start: 1, items: [{ text: '甲中乙' }],
      }] }],
    });
    expect(next.selection).toEqual(sel(next.text.indexOf('乙')));
    const out = indentList(next.text, next.selection, true)!;
    expect(out.text.slice(0, out.selection.start) + '回' + out.text.slice(out.selection.end))
      .toBe(parent + ' 上项\n' + sibling + ' 甲中回乙');
  });
  it('outdents selected siblings past descendants and keeps their backward selection', () => {
    const before = '9. parent\n   1. existing\n      - detail\n';
    const body = '   2) first\n   3) last';
    const next = indentList(before + body, sel(before.length, before.length + body.length, 'backward'), true)!;
    const expected = before + '10) first\n11) last';
    expect(next).toMatchObject({ text: expected, selection: sel(before.length, expected.length, 'backward') });
  });
  it.each<InlineFormat>(['**', '*', '`', '~~'])('%s toggles with selection intact', marker => {
    const before = 'an 😀 note';
    const selected = sel(3, 5, 'backward');
    const command = toggleFormat(before, selected, marker);
    expect(command.text).toBe('an ' + marker + '😀' + marker + ' note');
    expect(toggleFormat(command.text, command.selection, marker)).toMatchObject({ text: before, selection: selected });
  });
  it('selects the link address and pastes only valid absolute web URLs', () => {
    expect(insertLink('hello', sel(0, 5))).toMatchObject({ text: '[hello](https://)', selection: sel(8, 16) });
    expect(insertLink('', sel(0))).toMatchObject({ text: '[](https://)', selection: sel(3, 11) });
    expect(insertLink('a]b', sel(0, 3), 'https://e.test/(x)')?.text).toBe('[a\\]b](https://e.test/%28x%29)');
    expect(insertLink('a', sel(1), 'https://e.test/')).toBeNull();
    expect(insertLink('a', sel(0, 1), 'file:///local')).toBeNull();
  });
});

describe('literal find, links and task markers', () => {
  it.each(['file:///x', 'javascript:example', 'data:text/plain,a', 'vbscript:a', 'mailto:a@b',
    '/relative', '//host/x', 'http:foo', 'https:///a', 'https://', ' https://a', 'https://a\nb', 'https://a/\u0085',
    'https://a\\b'])('rejects %j', raw => expect(isSafeExternalUrl(raw)).toBeNull());
  it('preserves a valid parsed URL', () => expect(isSafeExternalUrl('HTTPS://EXAMPLE.ORG:443/a?b#c')).toBe('https://example.org/a?b#c'));
  it('finds non-overlapping UTF-16 matches without changing indexes during case folding', () => {
    const text = 'İ😀A.*\r\na.*';
    expect(findAllMatches(text, 'a.*')).toEqual([{ start: 3, end: 6 }, { start: 8, end: 11 }]);
    expect(findAllMatches(text, 'a.*', { caseSensitive: true })).toEqual([{ start: 8, end: 11 }]);
    expect(findAllMatches('aaa', 'aa')).toEqual([{ start: 0, end: 2 }]);
    expect(findAllMatches(text, '')).toEqual([]);
  });
  it('toggles just one source character and retains the persisted selection', () => {
    const text = '1. [ ] same\r\n   * [X] same';
    const selection = sel(2, 5, 'backward');
    expect(toggleTask(text, text.indexOf('X'), selection)).toEqual({ text: text.replace('X', ' '), selection });
    expect(toggleTask(text, 2, selection)).toBeNull();
  });
});

describe('editing structural boundaries', () => {
  it.each(['    - x', '\t- x', '    > y', '\t> y', '- root\n\n      - code'])('keeps indented code literal in %j', text => {
    expect(smartEnter(text, sel(text.length))).toBeNull();
    expect(indentList(text, sel(text.length))).toBeNull();
  });
  it.each(['* * *', '- - -', '_ _ _', '  *  * *  '])('leaves Enter native at %j', text => {
    expect(smartEnter(text, sel(text.length))).toBeNull();
  });
  it.each<InlineFormat>(['**', '*', '`', '~~'])('keeps sibling %s spans intact', marker => {
    const text = marker + 'foo' + marker + ' bar ' + marker + 'baz' + marker;
    expect(toggleFormat(text, sel(0, text.length), marker).text).toBe(marker + text + marker);
    expect(toggleFormat(text, sel(marker.length, text.length - marker.length), marker).text)
      .toBe(marker + marker + text.slice(marker.length, -marker.length) + marker + marker);
  });
  it.each<[string, number, string]>([['> - item', 4, '> item'], ['> ## heading', 5, '> heading'], ['#', 1, ''], ['> #', 3, '> '], ['- > item', 4, '- item'], ['- ## head', 5, '- head']])
    ('removes the innermost prefix in %j', (text, at, after) => {
      expect(unwrapPrefix(text, at)?.text).toBe(after);
    });
  it.each(['| A | B |\n|---|---|\n| 1 |', '```ts\nx\n```', '# title', '> quote'])
    ('separates a single pasted block %j', pasted => {
      expect(blockPaste('leftright', sel(4), pasted)).toBe('\n\n' + pasted + '\n\n');
    });
  it('refreshes the active query once a literal Replace All has committed', () => {
    const editor = { text: 'cat CAT', getSelection: () => sel(0), revealRange() {},
      replaceRange(start: number, end: number, replacement: string) {
        this.text = this.text.slice(0, start) + replacement + this.text.slice(end);
        return true;
      } };
    const find = new FindReplaceController(editor, () => {});
    find.search('CAT', { caseSensitive: true });
    const changes: number[] = [];
    find.addEventListener('change', () => changes.push(find.matches.length));
    expect(find.replaceAllMatches('cat', '$&')).toBe(2);
    expect([editor.text, find.index, changes]).toEqual(['$& $&', -1, [0]]);
  });
});

describe('rendered editor boundaries', () => {
  let editor: MarkdownEditor;
  function open(text: string) {
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('CSS', { supports: () => true });
    const input = document.createElement('textarea');
    document.body.append(input);
    editor = new MarkdownEditor(input);
    editor.set(text, sel(0));
    return input;
  }
  afterEach(() => { editor?.destroy(); document.body.replaceChildren(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('materializes only the chosen short cell on IME commit and retains a local caret', () => {
    const text = '| A | B | C |\r\n|---|---|---|\r\n| 1 |';
    const input = open(text);
    document.querySelector<HTMLElement>('td:last-child .markdown-leaf')!.click();
    expect([editor.text, input.value, editor.currentMode]).toEqual([text, '', 'local']);
    input.dispatchEvent(new CompositionEvent('compositionstart'));
    input.value = '中';
    input.dispatchEvent(new InputEvent('input', { isComposing: true }));
    const leaf = input.parentElement;
    expect(leaf?.closest('td')?.cellIndex).toBe(2);
    input.dispatchEvent(new CompositionEvent('compositionend', { data: '中' }));
    expect(editor.text).toBe(text.slice(0, -1) + '| | 中 |');
    expect([input.value, input.selectionStart]).toEqual(['中', 1]);
    expect(input.closest('td')?.cellIndex).toBe(2);
  });

  it('replaces the entire empty list marker on block paste at local offset zero', () => {
    const input = open('# keep\r\n\r\n- ');
    document.querySelector<HTMLElement>('li .markdown-leaf')!.click();
    input.setSelectionRange(0, 0);
    input.dispatchEvent(Object.assign(new Event('paste', { bubbles: true, cancelable: true }), {
      clipboardData: { types: ['text/plain'], getData: () => '```\nx\n```', files: [] },
    }));
    expect(editor.text).toBe('# keep\r\n\r\n```\r\nx\r\n```');
    expect(document.querySelector('pre code')?.textContent?.trim()).toBe('x');
  });

  it('binds the following source row to the outer table after an inline HTML table', () => {
    const text = '| A | B |\n|---|---|\n| <table><tr><td>inner</td></tr></table> | x |\n| next | y |';
    open(text);
    const rows = document.querySelectorAll(':scope .markdown-block > table > tbody > tr');
    expect(rows).toHaveLength(2);
    expect([...rows[1].querySelectorAll<HTMLElement>('.markdown-leaf')].map(el => el.dataset.source)).toEqual(['next', 'y']);
  });

  it('retains the reading selection when its replacement is canceled', () => {
    const source = '# head\n\nparagraph';
    const input = open(source);
    const node = document.querySelector('p')!.firstChild!;
    getSelection()!.setBaseAndExtent(node, 4, node, 1);
    input.addEventListener('beforeinput', e => e.preventDefault(), { once: true });
    node.parentElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true }));
    expect([editor.text, editor.currentMode, getSelection()!.toString()]).toEqual([source, 'reading', 'ara']);
  });

  it('cancels a local checkbox edit in place and toggles the shifted marker on the next click', () => {
    const text = '- [ ] alpha\n\n- [ ] beta';
    const input = open(text);
    document.querySelector<HTMLElement>('li .markdown-leaf')!.click();
    input.setRangeText(' long', input.value.length, input.value.length, 'end');
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    const boxes = document.querySelectorAll<HTMLInputElement>('li input');
    const second = boxes[1];
    vi.spyOn(second, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 12, 12));
    const click = () => second.parentElement!.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 5, clientY: 5 }));
    const events: string[] = [];
    for (const type of ['beforeinput', 'input']) input.addEventListener(type, () => events.push(type));
    input.addEventListener('beforeinput', e => e.preventDefault(), { once: true });
    click();
    expect([editor.currentMode, input.value, second.checked]).toEqual(['local', 'alpha long', false]);
    click();
    expect([editor.text, events]).toEqual(['- [ ] alpha long\n\n- [x] beta', ['beforeinput', 'beforeinput', 'input']]);
  });

  it('finds earlier source matches after encountering a later leaf in DOM order', () => {
    open('<table><tr><td>\n\n**early**\n\n</td></tr>\n\n**late**\n\n</table>');
    expect([...document.querySelectorAll('p.markdown-leaf')].map(el => el.textContent)).toEqual(['late', 'early']);
    const shown = vi.spyOn(FindHighlights.prototype, 'show').mockImplementation(() => {});
    editor.findMatches('early');
    expect(shown.mock.lastCall?.[0].map(hit => hit.range.toString())).toEqual(['early']);
  });

  it('coalesces fallback scroll paints and cancels a pending paint on clear', () => {
    const input = open('# find');
    const preview = input.closest<HTMLElement>('.markdown-document')!;
    const highlights = new FindHighlights(preview);
    const range = document.createRange();
    const rects = vi.fn(() => []);
    Object.assign(range, { getClientRects: rects });
    vi.stubGlobal('Highlight', undefined);
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    const cancel = vi.fn();
    vi.stubGlobal('cancelAnimationFrame', cancel);
    highlights.show([{ range, active: true }]);
    for (let i = 0; i < 3; i++) preview.dispatchEvent(new Event('scroll'));
    expect(rects).toHaveBeenCalledTimes(1);
    expect(frames).toHaveLength(1);
    frames[0](0);
    expect(rects).toHaveBeenCalledTimes(2);
    preview.dispatchEvent(new Event('scroll'));
    highlights.show([]);
    expect(cancel).toHaveBeenCalledWith(2);
  });
});
