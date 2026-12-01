import { marked } from 'marked';

// Marked re-lexes a dedented copy at each container level and searches the
// remaining inline text for closing emphasis delimiters. Bound those two
// shapes before entering the synchronous lexer on the WebView thread.
const maxDepth = 32;
const maxOpeners = 128;

function exceedsPreviewBudget(source: string) {
  if (source.length < maxDepth) return false;
  const indents: number[] = [];
  const container = /(?:>[ \t]*|(?:[-+*]|\d{1,9}[.)])[ \t]+)/y;
  const fenceLine = /(`{3,}|~{3,})([^\r\n]*)(?:\r\n?|\n|$)/y;
  const skipLine = /[^\r\n]*(?:\r\n?|\n|$)/y;
  const syntax = /[\r\n*_]/g;
  const whitespace = /\s/;
  const punctuation = /[\p{P}\p{S}]/u;
  let openers = 0;
  let fence = '';
  let pos = 0;
  while (pos < source.length) {
    const lineStart = pos;
    let hasTab = false;
    while (source[pos] === ' ' || source[pos] === '\t') {
      if (source[pos] === '\t') hasTab = true;
      pos++;
    }
    const indent = pos - lineStart;
    const indentedCode = indent >= 4 || hasTab;
    if (!indentedCode && (source[pos] === '`' || source[pos] === '~')) {
      fenceLine.lastIndex = pos;
      const match = fenceLine.exec(source);
      if (match && (fence || match[1][0] === '~' || !match[2].includes('`'))) {
        if (!fence) fence = match[1];
        else if (match[1].startsWith(fence) && !match[2].trim()) fence = '';
        pos = fenceLine.lastIndex;
        continue;
      }
    }

    if (pos === source.length || source[pos] === '\r' || source[pos] === '\n') {
      if (!fence) openers = 0;
    } else if (fence || (!indents.length && indentedCode)) {
      skipLine.lastIndex = pos;
      skipLine.test(source);
      pos = skipLine.lastIndex;
      continue;
    } else {
      container.lastIndex = pos;
      let depth = 0;
      while (container.test(source)) {
        if (++depth > maxDepth) return true;
        pos = container.lastIndex;
      }
      if (depth) {
        while (indents.length && indents[indents.length - 1] >= indent) indents.pop();
        indents.push(indent);
        if (indents.length > maxDepth) return true;
        openers = 0;
      } else if (!indent) indents.length = 0;

      // Skip ordinary prose without materializing lines or delimiter matches.
      syntax.lastIndex = pos;
      for (;;) {
        if (!syntax.test(source)) return false;
        pos = syntax.lastIndex - 1;
        if (source[pos] === '\r' || source[pos] === '\n') break;
        const start = pos;
        do { pos++; } while (source[pos] === '*' || source[pos] === '_');
        const leftSpace = start === lineStart || whitespace.test(source[start - 1]);
        const rightSpace = pos === source.length || whitespace.test(source[pos]);
        if (leftSpace && !rightSpace && ++openers > maxOpeners) return true;
        if (!leftSpace && openers && (rightSpace || punctuation.test(source[pos]))) openers--;
        syntax.lastIndex = pos;
      }
    }
    if (source[pos] === '\r') pos++;
    if (source[pos] === '\n') pos++;
  }
  return false;
}

// Null selects an editable literal preview. Command callers must also
// leave the source untouched when structural information is unavailable.
export function safeMarkedLexer(source: string) {
  return exceedsPreviewBudget(source) ? null : marked.lexer(source);
}
