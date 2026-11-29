import { describe, expect, it } from 'vitest';
import { marked, type Token } from 'marked';
import { corpus } from './markdown-spec-corpus';
import { checkOffsets } from './markdown-spec-offsets';
import { inlineRuns, sourceBoundary, visibleBoundary } from '../src/markdown-offsets';

// The inline inputs to the block parser include headings, nested list text and
// table cells. Preserve each document's reference definitions for every input.
function inlineInputs(tokens: Token[]) {
  const inputs: { text: string; tokens: Token[]; tableCell?: boolean }[] = [];
  marked.walkTokens(tokens, t => {
    if ((t.type === 'paragraph' || t.type === 'heading' || t.type === 'text') && t.tokens) {
      inputs.push({ text: t.text, tokens: t.tokens });
    }
    if (t.type === 'table') {
      // Cell.text has already lost one backslash per literal pipe.
      for (const cell of [t.header, ...t.rows].flat()) {
        inputs.push({ text: cell.text.replaceAll('|', '\\|'), tokens: cell.tokens, tableCell: true });
      }
    }
  });
  return inputs;
}

// Block-context tokens retain reference resolution and inline display text.
// HTML tokens need the browser's tree builder for their text projection.
function displayText(tokens: Token[]): string | undefined {
  const parts: string[] = [];
  for (const t of tokens) {
    if (t.type === 'html') return;
    if (t.type === 'br' || t.type === 'image') continue;
    const value = 'tokens' in t && t.tokens ? displayText(t.tokens) : 'text' in t ? t.text : undefined;
    if (value === undefined) return;
    parts.push(value);
  }
  return parts.join('');
}

for (const { suite, section, id, markdown } of corpus) {
  const tokens = marked.lexer(markdown);
  const inputs = inlineInputs(tokens);
  if (!inputs.length) continue;
  describe(suite + ' / ' + section + ' #' + id, () => {
    inputs.forEach((input, i) => {
      it('inline ' + (i + 1), () => {
        const issues = checkOffsets(input.text, tokens.links, displayText(input.tokens), input.tableCell);
        expect(issues, issues.join('\n')).toEqual([]);
      });
    });
  });
}

it('maps both sides of hidden delimiters and preserves UTF-16 indexes inside astral text', () => {
  const source = 'a`😀`b';
  const runs = inlineRuns(source, {});
  expect(runs.map(r => r.text).join('')).toBe('a😀b');
  expect([0, 1, 2, 3, 4].map(i => sourceBoundary(runs, i, false))).toEqual([0, 1, 3, 4, 6]);
  expect([0, 1, 2, 3, 4].map(i => sourceBoundary(runs, i, true))).toEqual([0, 2, 3, 5, 6]);
  expect(Array.from({ length: 7 }, (_, i) => visibleBoundary(runs, i))).toEqual([0, 1, 1, 2, 3, 3, 4]);
});
