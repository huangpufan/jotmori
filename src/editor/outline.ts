import type { Token } from 'marked';
import { sourceMap } from './offsets';
import { containerOffsets } from './quote';
import { safeMarkedLexer } from './safe-marked';

export interface Heading { level: number; title: string; start: number; end: number }

export function extractOutline(source: string): Heading[] {
  const headings: Heading[] = [];
  const map = source.includes('\r') ? sourceMap(source) : undefined;
  const text = map?.value ?? source;
  const visit = (tokens: Token[], body: string, original: (at: number) => number) => {
    let cursor = 0;
    for (const token of tokens) {
      const start = body.indexOf(token.raw, cursor);
      if (start < 0) continue;
      cursor = start + token.raw.length;
      if (token.type === 'heading') {
        const atx = /^( {0,3})#{1,6}(?=[ \t\n]|$)[^\n]*/.exec(token.raw);
        if (atx) {
          headings.push({ level: token.depth, title: token.text,
            start: original(start + atx[1].length), end: original(start + atx[0].length) });
        } else {
          // Setext heading: underline follows the heading text line(s).
          const firstLine = /^[^\n]*/.exec(token.raw)?.[0] ?? token.text;
          const lead = firstLine.length - firstLine.trimStart().length;
          headings.push({ level: token.depth, title: token.text.replace(/\n+/g, ' ').trim(),
            start: original(start + lead), end: original(start + firstLine.trimEnd().length) });
        }
      } else if (token.type === 'list') {
        visit(token.items, token.raw, at => original(start + at));
      } else if (token.type === 'blockquote' || token.type === 'list_item') {
        const offsets = containerOffsets(token.raw, token.text, (line, row) => token.type === 'blockquote'
          ? line.match(/^ {0,3}>/)?.[0].length ?? 0
          : row ? 0 : line.match(/^ *(?:[-+*]|\d+[.)])/)?.[0].length ?? 0);
        visit(token.tokens ?? [], token.text, at => original(start + offsets[at]));
      }
    }
  };
  visit(safeMarkedLexer(text) ?? [], text, at => map?.offsets[at] ?? at);
  return headings;
}
