import { marked } from 'marked';

// Marked re-lexes a dedented copy at each container level and searches the
// remaining inline text for closing emphasis delimiters. Bound those two
// shapes before entering the synchronous lexer on the WebView thread.
const maxDepth = 32;
const maxOpeners = 128;

function exceedsPreviewBudget(source: string) {
  if (source.length < maxDepth) return false;
  const indents: number[] = [];
  let openers = 0;
  let fence = '';
  for (const line of source.split(/\r\n?|\n/)) {
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (delimiter?.[1].startsWith(fence) && !delimiter[2].trim()) fence = '';
      continue;
    }
    if (delimiter && !(delimiter[1][0] === '`' && delimiter[2].includes('`'))) {
      fence = delimiter[1];
      continue;
    }
    if (!line.trim()) { openers = 0; continue; }

    const markers = /^[ \t]*(?:>[ \t]*|(?:[-+*]|\d{1,9}[.)])[ \t]+)+/.exec(line);
    // At the top level four leading columns introduce an indented code block.
    if (!indents.length && /^(?: {4}| {0,3}\t)/.test(line)) continue;
    if (markers) {
      const prefix = markers[0];
      if ((prefix.match(/>|[-+*]|[.)]/g)?.length ?? 0) > maxDepth) return true;
      const indent = prefix.search(/\S/);
      while (indents.length && indents[indents.length - 1] >= indent) indents.pop();
      indents.push(indent);
      if (indents.length > maxDepth) return true;
      openers = 0;
    } else if (/^\S/.test(line)) indents.length = 0;

    for (const match of line.matchAll(/[*_]+/g)) {
      const at = match.index;
      const end = at + match[0].length;
      const leftSpace = at === 0 || /\s/.test(line[at - 1]);
      const rightSpace = end === line.length || /\s/.test(line[end]);
      if (!leftSpace && rightSpace) openers = Math.max(0, openers - 1);
      if (leftSpace && !rightSpace && ++openers > maxOpeners) return true;
    }
  }
  return false;
}

// Null selects an editable literal preview. Command callers must also
// leave the source untouched when structural information is unavailable.
export function safeMarkedLexer(source: string) {
  return exceedsPreviewBudget(source) ? null : marked.lexer(source);
}
