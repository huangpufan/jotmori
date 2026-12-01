import { marked } from 'marked';
import type { Selection } from '../history';
import { lineEnd, lineStart, nearbyEnding, splice } from './line-ops';
import { safeMarkedLexer } from './safe-marked';

const pairs = new Map(Object.entries({ '`':'`', '*':'*', '~':'~', '(':')', '[':']', '"':'"', '「':'」', '（':'）' }));

export function wrapSelection(text: string, selection: Selection, key: string) {
  const close = pairs.get(key);
  const { start, end, direction } = selection;
  if (!close || start === end) return null;
  return splice(text, start, end, key + text.slice(start, end) + close, 'insertReplacementText',
    start + key.length, end + key.length, direction);
}

export function closeFence(text: string, selection: Selection) {
  const { start, end } = selection;
  if (start !== end || end !== lineEnd(text, end)) return null;
  const from = lineStart(text, start);
  const match = /^([ \t]*(?:>[ \t]*)*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?)(`{3,})[^`]*$/.exec(text.slice(from, start));
  if (!match) return null;
  const [, prefix, fence] = match;
  const continuation = prefix.replace(/[-+*]|\d+[.)]/g, marker => ' '.repeat(marker.length));
  const nl = nearbyEnding(text, from, end);
  const next = nl + continuation;
  // Probe the parser's container context. A closing delimiter or a literal
  // triple backtick inside an existing fence must never create another pair.
  let probe = 'jotmori-fence-body';
  while (text.includes(probe)) probe += probe;
  const tokens = safeMarkedLexer(text.slice(0, end) + next + probe + text.slice(end));
  if (!tokens) return null;
  let insertion: string | undefined;
  marked.walkTokens(tokens, token => {
    if (token.type !== 'code' || token.text.split('\n', 1)[0] !== probe) return;
    // An earlier fence with an empty first line can consume the candidate as
    // code. Only the fence directly above the probe owns this Enter.
    const lines = token.raw.trimEnd().split('\n');
    if (!lines[0].trimStart().startsWith(fence) || lines[1]?.trimStart() !== probe) return;
    const closed = new RegExp('^ {0,3}`{' + fence.length + ',}[ \t]*$').test(lines.at(-1)!);
    insertion = closed ? next : next + next + fence;
  });
  return insertion === undefined ? null : splice(text, start, end, insertion, 'insertParagraph', start + next.length);
}
