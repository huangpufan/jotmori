import { assert, it } from 'vitest';
import { Lexer } from 'marked';
import type { EditorState, Selection } from '../../src/history';
import { computeLineDiff, collapseDiffHunks } from '../../src/diff';
import { closeFence, wrapSelection } from '../../src/editor/autopair';
import { blockPaste, indentList, insertLink, smartEnter, toggleFormat, unwrapPrefix } from '../../src/editor/ergonomics';
import { findAllMatches } from '../../src/editor/find-replace';
import { codeCommand, lineCommand } from '../../src/editor/line-ops';
import { extractOutline, type Heading } from '../../src/editor/outline';
import { containerOffsets } from '../../src/editor/quote';
import { safeMarkedLexer } from '../../src/editor/safe-marked';
import { deleteTableRow, insertTableRow, toggleAlignment } from '../../src/editor/table-edit';
import { toggleTask } from '../../src/editor/task-toggle';
import { caret, random } from './oracle';

const count = 2048;
const words = ['中文', '👨‍👩‍👧‍👦', '🧑‍💻', '\ud800', '\udfff', 'e\u0301', 'İ', 'a[b]', '行末'];
const endings = ['\n', '\r', '\r\n'];
function note(seed: number) {
  const rand = random(seed);
  const pick = <T>(items: readonly T[]) => items[rand(items.length)];
  const word = () => pick(words) + pick(words);
  const heading = (prefix: string, level: number) => ({ prefix, level, title: word() });
  const headings = [heading('', 1 + rand(6)), heading('> > ', 2), heading('- ', 3)];
  const titleLine = (h: typeof headings[number]) => h.prefix + '#'.repeat(h.level) + ' ' + h.title;
  const task = '- [ ] ' + word();
  const row = '| ' + word() + ' | a\\|b |';
  const fence = pick(['~~~', '```']);
  const blocks = [
    ...headings.map(h => ({ lines: [titleLine(h)], h })),
    ...[
      [task, '  - ' + word()], ['> quoted ' + word(), '> > nested ' + word()],
      [fence, '# fenced', fence], ['---', '', '    # indented', '    ' + word()],
      ['| 左 | 右 |', '| --- | :---: |', row], ['---'], [word()],
    ].map(lines => ({ lines, h: undefined })),
  ];
  let text = '';
  const expected: Heading[] = [];
  while (blocks.length) {
    const [{ lines, h }] = blocks.splice(rand(blocks.length), 1);
    if (text) text += pick(endings).repeat(2);
    if (h) expected.push({ level: h.level, title: h.title, start: text.length + h.prefix.length,
      end: text.length + lines[0].length });
    text += lines.join(pick(endings));
  }
  if (rand(2)) text += pick(endings);
  const a = rand(text.length + 1), b = rand(3) ? a : rand(text.length + 1);
  const selection: Selection = { start: Math.min(a, b), end: Math.max(a, b), direction: a === b ? 'none' : a < b ? 'forward' : 'backward' };
  return { text, expected, task, row, selection, pick, rand };
}

// Continue through the entire corpus on failure and retain the first independently replayable seed.
function corpus(property: (sample: ReturnType<typeof note>, seed: number) => void) {
  let failures = 0;
  let first: Error | undefined;
  for (let seed = 0; seed < count; seed++) {
    try { property(note(seed), seed); }
    catch (cause) {
      failures++;
      first ??= new Error('seed=' + seed, { cause });
    }
  }
  if (first) throw new Error(failures + '/' + count + ' cases failed, first ' + first.message, { cause: first.cause });
}

function bounds(text: string, { start, end }: { start: number; end: number }, operation: string) {
  assert(Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= end && end <= text.length,
    operation + ' returned [' + start + ', ' + end + '] for length ' + text.length);
}

it('keeps every command selection in UTF-16 bounds on 2048 mixed Markdown notes', () => {
  const hits = new Set<string>();
  corpus(({ text, task, row, selection, pick, rand }) => {
    const marker = text.indexOf(task) + 3;
    const body = text.indexOf(row);
    const check = (op: string, result: EditorState | null) => {
      if (!result) return;
      hits.add(op);
      bounds(result.text, result.selection, op);
    };
    const loc = rand(2) ? selection : caret(marker + 3);
    check('enter', smartEnter(text, loc));
    check('unwrap', unwrapPrefix(text, loc.start));
    check('indent', indentList(text, loc, !!rand(2)));
    check('format', toggleFormat(text, selection, pick(['**', '*', '`', '~~'] as const)));
    check('link', insertLink(text, selection, rand(2) ? undefined : 'https://example.org/(note)'));
    check('line', lineCommand(text, selection, pick(['up', 'down', 'task', 'duplicate', 'delete', 0, 6] as const)));
    const literal = text.indexOf('# fenced');
    check('code', codeCommand(text, caret(literal + rand(9)), literal, '', pick(['Tab', 'Enter'] as const), !!rand(2)));
    check('row+', insertTableRow(text, body, 2, rand(2)));
    check('row-', deleteTableRow(text, body, text.indexOf('| 左')));
    check('align', toggleAlignment(text, text.indexOf('| ---'), rand(2)));
    check('pair', wrapSelection(text, selection, pick(['「', '（', '"', '[', '('])));
    const fence = text.indexOf('```');
    check('fence', closeFence(text, fence < 0 ? selection : caret(fence + 3)));
    const toggled = toggleTask(text, marker, selection);
    if (!toggled) throw new Error('Expected a task marker at ' + marker);
    check('toggle', toggled);
    assert.equal(toggled.text, text.slice(0, marker) + 'x' + text.slice(marker + 1));
    assert.deepEqual(toggleTask(toggled.text, marker, toggled.selection), { text, selection });
    const pasted = blockPaste(text, loc, row + '\r\n\r\n# paste');
    if (pasted !== null) {
      hits.add('paste');
      assert.equal(pasted.replace(/^\n+|\n+$/g, ''), row + '\n\n# paste');
    }
  });
  assert.deepEqual([...hits].sort(), ['enter', 'unwrap', 'indent', 'format', 'link', 'line', 'code', 'row+', 'row-',
    'align', 'pair', 'fence', 'toggle', 'paste'].sort());
});

it('renders the selected inline-code payload and restores its exact source selection', () => {
  corpus(({ pick, rand }) => {
    const ticks = '`'.repeat(1 + rand(6));
    const word = pick(words);
    const payload = pick([ticks + word, word + ticks, word + ticks + word, ' ' + word + ticks + ' ']);
    const source = 'a ' + payload + ' z';
    const selection = { start: 2, end: 2 + payload.length, direction: pick(['forward', 'backward'] as const) };
    const command = toggleFormat(source, selection, '`');
    const tokens = Lexer.lexInline(command.text.slice(2, -2));
    assert.equal(tokens.length, 1);
    assert.deepInclude(tokens[0], { type: 'codespan', text: payload });
    assert.equal(command.text.slice(command.selection.start, command.selection.end), payload);
    const reverted = toggleFormat(command.text, command.selection, '`');
    assert.deepEqual({ text: reverted.text, selection: reverted.selection }, { text: source, selection });
  });
});

it('moves complete list payloads across their physical separator and reverses the move', () => {
  corpus(({ pick, rand }) => {
    const q = pick(['', '> ', '> > ']), nl = () => pick(endings);
    const first = q + '- parent ' + pick(words) + nl() + q + 'lazy ' + pick(words) + nl() + q + '  - child';
    const second = q + '- sibling ' + pick(words) + nl() + q + 'more';
    const gap = rand(2) ? nl() : nl() + q + ' ' + nl();
    const text = first + gap + second, selection = caret(first.indexOf('parent') + rand(6));
    const moved = lineCommand(text, selection, 'down')!;
    assert.equal(moved.text, second + gap + first);
    assert.deepEqual(moved.selection, caret(second.length + gap.length + selection.start));
    const original = lineCommand(moved.text, moved.selection, 'up')!;
    assert.deepEqual({ text: original.text, selection: original.selection }, { text, selection });
  });
});

it('finds literal code-point sequences at exact UTF-16 offsets', () => {
  corpus(({ text, pick }) => {
    const query = pick(words);
    const expected = [];
    let offset = 0;
    // A lone surrogate is searchable as a code point, including next to a valid pair.
    const points = Array.from(text), needle = Array.from(query);
    for (let i = 0; i < points.length;) {
      if (needle.every((point, j) => points[i + j] === point)) {
        expected.push({ start: offset, end: offset + query.length });
        i += needle.length;
        offset += query.length;
      } else {
        offset += points[i++].length;
      }
    }
    const matches = findAllMatches(text, query, { caseSensitive: true });
    assert.deepEqual(matches, expected);
    for (const match of matches) bounds(text, match, 'find');
  });
});

it('maps only real ATX headings back to their exact original ranges, including container prefixes', () => {
  corpus(({ text, expected }) => {
    const actual = extractOutline(text);
    assert.deepEqual(actual, expected);
    for (const h of actual) assert.equal(text.slice(h.start, h.end), '#'.repeat(h.level) + ' ' + h.title);
  });
});

it('maps every quoted content unit and its end back to its original column', () => {
  corpus(({ pick, rand }) => {
    const lines = Array.from({ length: 2 + rand(6) }, () => pick(words));
    let raw = '';
    const expected: number[] = [];
    for (const line of lines) {
      if (raw) { expected.push(raw.length); raw += '\n'; }
      raw += pick(['>', '> ', '>\t']);
      for (let i = 0; i < line.length; i++) expected.push(raw.length + i);
      raw += line;
    }
    expected.push(raw.length);
    assert.deepEqual(containerOffsets(raw, lines.join('\n'), () => 1), expected);
  });
});

function diffCase(sample: ReturnType<typeof note>, seed: number) {
  const { text, selection, pick } = sample;
  const old = seed === 0 ? '\r' : text;
  const next = seed === 0 ? '\n' : text.slice(0, selection.start) + pick([...words, '', ...endings]) + text.slice(selection.end);
  const diff = computeLineDiff(old, next, { maxMs: 1000 });
  assert.equal(diff.truncated, false, 'small fixture unexpectedly truncated');
  return { old, next, lines: diff.lines };
}

it('reconstructs both normalized inputs exactly from each complete line diff', () => {
  const normalize = (s: string) => s.replace(/\r\n?/g, '\n');
  corpus((sample, seed) => {
    const { old, next, lines } = diffCase(sample, seed);
    const before = lines.filter(l => l.kind !== 'insert').map(l => l.text).join('\n');
    const after = lines.filter(l => l.kind !== 'delete').map(l => l.text).join('\n');
    assert.deepEqual([before, after], [normalize(old), normalize(next)]);
  });
});

it('keeps every changed line visible and restores every folded line in order', () => {
  corpus((sample, seed) => {
    const { lines } = diffCase(sample, seed);
    const hunks = collapseDiffHunks(lines, sample.rand(6));
    const changes = (item: { kind: string }) => item.kind === 'insert' || item.kind === 'delete';
    assert.deepEqual(hunks.filter(changes), lines.filter(changes));
    assert.deepEqual(hunks.flatMap(h => h.kind === 'fold' ? h.lines : [h]), lines);
  });
});

const refused = '- a\n' + '>'.repeat(33) + ' b';
const firstItem = caret(3);
const structural = {
  smartEnter: () => smartEnter(refused, firstItem)?.text,
  unwrapPrefix: () => unwrapPrefix(refused, 2)?.text,
  indentList: () => indentList(refused, firstItem)?.text,
  blockPaste: () => {
    const inserted = blockPaste(refused, firstItem, '# h');
    return inserted === null ? undefined : refused.slice(0, 3) + inserted + refused.slice(3);
  },
  taskLine: () => lineCommand(refused, firstItem, 'task')?.text,
  headingLine: () => lineCommand(refused, firstItem, 1)?.text,
};
it.each(Object.entries(structural))('%s leaves a literal-fallback document untouched', (_, command) => {
  assert.equal(safeMarkedLexer(refused), null);
  assert.equal(command() ?? refused, refused);
});

it('declines structural paste when the clipboard itself needs literal fallback', () => {
  assert.equal(safeMarkedLexer(refused), null);
  assert.equal(blockPaste('a', caret(1), refused), null);
});
