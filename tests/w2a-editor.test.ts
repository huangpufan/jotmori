import { describe, expect, it } from 'vitest';
import { indentList, insertLink, smartEnter, toggleFormat, type InlineFormat } from '../src/editor/ergonomics';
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
