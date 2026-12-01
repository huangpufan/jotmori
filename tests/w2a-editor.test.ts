import { describe, expect, it } from 'vitest';
import { marked } from 'marked';
import { blockPaste, indentList, insertLink, smartEnter, toggleFormat, unwrapPrefix, type InlineFormat } from '../src/editor/ergonomics';
import { findAllMatches } from '../src/editor/find-replace';
import { isSafeExternalUrl } from '../src/editor/links';
import { toggleTask } from '../src/editor/task-toggle';
import type { Selection } from '../src/history';

const sel = (start: number, end = start, direction: Selection['direction'] = 'none'): Selection => ({ start, end, direction });

describe('writing commands in source coordinates', () => {
  it.each([
    ['- foo', '- foo\n- '], ['  * foo', '  * foo\n  * '], ['\t+ foo', '\t+ foo\n\t+ '],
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
    expect(indentList('\t- text', sel(3), true)).toMatchObject({ text: '- text', selection: sel(2) });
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
