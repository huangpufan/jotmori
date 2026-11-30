import { describe, expect, it, vi } from 'vitest';
import { clipboardText, isMarkdown } from '../src/editor/html';
import { deletionRange } from '../src/editor/offsets';

describe('clipboard plain text', () => {
  it.each([
    { types: ['Files'], files: 1, text: '', expected: undefined },
    { types: ['image/png'], files: 0, text: '', expected: undefined },
    { types: ['text/html'], files: 0, text: '', expected: undefined },
    { types: ['text/plain', 'Files'], files: 1, text: '', expected: undefined },
    { types: ['text/plain', 'Files'], files: 0, text: '', expected: undefined },
    { types: ['text/plain'], files: 1, text: '', expected: undefined },
    { types: ['text/plain'], files: 0, text: '', expected: '' },
    { types: ['text/plain', 'Files'], files: 1, text: 'caption', expected: 'caption' },
  ])('extracts $expected from $types with $files files and "$text"', ({ types, files, text, expected }) => {
    const getData = vi.fn().mockReturnValue(text);
    expect(clipboardText({ types, files: { length: files } as FileList, getData })).toBe(expected);
    if (types.includes('text/plain')) expect(getData).toHaveBeenCalledWith('text/plain');
    else expect(getData).not.toHaveBeenCalled();
  });

  it('handles a missing clipboard', () => expect(clipboardText(null)).toBeUndefined());
});

describe('first deletion from a recalled UTF-16 caret', () => {
  it.each(['\r\n', '🧑🏽‍💻', 'e\u0301'])('removes the complete grapheme %j in either direction', part => {
    const text = 'a' + part + 'b', end = 1 + part.length;
    expect(deletionRange(text, 1, false)).toEqual({ start: 1, end });
    expect(deletionRange(text, end, true)).toEqual({ start: 1, end });
  });

  it('stops at document boundaries', () => {
    expect(deletionRange('# a', 0, true)).toEqual({ start: 0, end: 0 });
    expect(deletionRange('# a', 3, false)).toEqual({ start: 3, end: 3 });
  });
});

it('detects inline and block Markdown for the reading surface', () => {
  expect(isMarkdown('plain text')).toBe(false);
  expect(isMarkdown('a **word**')).toBe(true);
  expect(isMarkdown('> quote')).toBe(true);
});
