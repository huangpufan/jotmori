import { Lexer, type Links, type Token } from 'marked';
import { omittedParagraphPadding } from './safe-marked';

let decoder: HTMLTextAreaElement | undefined;

interface Run { text: string; start: number; end: number }

// The block lexer and textarea normalize line endings. GFM also removes
// one escape before every literal pipe in a cell, even inside a codespan.
export function sourceMap(raw: string, tableCell = false) {
  const offsets = [0];
  let value = '';
  for (let i = 0; i < raw.length; i++) {
    let char = raw[i];
    if (char === '\r') {
      if (raw[i + 1] === '\n') i++;
      char = '\n';
    } else if (tableCell && char === '\\' && raw[i + 1] === '|') char = raw[++i];
    value += char;
    offsets.push(i + 1);
  }
  return { raw, value, offsets };
}

/** Map visible UTF-16 text to source, keeping hidden delimiters and URL destinations out of caret hits. */
export function inlineRuns(source: string, links: Links, tableCell = false): Run[] {
  const map = source.includes('\r') || (tableCell && source.includes('\\|')) ? sourceMap(source, tableCell) : undefined;
  const offsets = map?.offsets;
  const lexer = new Lexer();
  lexer.tokens.links = links;
  const runs: Run[] = [];
  const add = (text: string, start: number, length = text.length) => {
    if (!text.length) return;
    if (!offsets) { runs.push({ text, start, end: start + length }); return; }
    // Keep a contracted pipe/line break in its own run so both boundaries of
    // every following character still use the original UTF-16 coordinates.
    let from = 0;
    if (length === text.length) {
      for (let i = 0; i < length; i++) {
        if (offsets[start + i + 1] === offsets[start + i] + 1) continue;
        if (i > from) runs.push({ text: text.slice(from, i), start: offsets[start + from], end: offsets[start + i] });
        runs.push({ text: text[i], start: offsets[start + i], end: offsets[start + i + 1] });
        from = i + 1;
      }
    }
    if (from < text.length) runs.push({ text: text.slice(from), start: offsets[start + from], end: offsets[start + length] });
  };
  const visit = (tokens: Token[], at: number) => {
    for (const token of tokens) {
      const raw = token.raw;
      const start = at;
      at += raw.length;
      if (['html', 'br', 'image'].includes(token.type)) continue;
      if (token.type === 'codespan') {
        const fence = raw.match(/^`+/)![0].length;
        const body = raw.slice(fence, -fence).replace(/\n/g, ' ');
        add(token.text, start + fence + Number(body.length !== token.text.length));
      } else if (token.type === 'escape') {
        add(raw.slice(1), start, raw.length);
      } else if ('tokens' in token && Array.isArray(token.tokens)) {
        let left = 0;
        if (token.type === 'link' && /^[<\[]/.test(raw)) left = 1;
        if (token.type === 'strong') left = 2;
        if (token.type === 'em') left = 1;
        if (token.type === 'del') left = raw.startsWith('~~') ? 2 : 1;
        visit(token.tokens, start + left);
      } else {
        let from = 0;
        for (const match of raw.matchAll(/&(?:#([0-9]{1,7})|#[xX]([\da-fA-F]{1,6})|[a-zA-Z][a-zA-Z0-9]{1,31});/g)) {
          add(raw.slice(from, match.index), start + from);
          let value = match[0];
          if (match[1] || match[2]) {
            const point = match[1] ? Number(match[1]) : parseInt(match[2], 16);
            value = point && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
              ? String.fromCodePoint(point) : '\uFFFD';
          } else if (typeof document !== 'undefined') {
            const decode = decoder ??= document.createElement('textarea');
            decode.innerHTML = value;
            value = decode.value;
          }
          add(value, start + match.index, match[0].length);
          from = match.index + match[0].length;
        }
        add(raw.slice(from), start + from);
      }
    }
  };
  const value = map?.value ?? source;
  const tokens = lexer.inlineTokens(value);
  visit(tokens, 0);
  if (tableCell) return runs;
  const gaps = omittedParagraphPadding(links, value);
  if (!gaps) return runs;
  // Clip visible text at omitted physical columns, after mapping CRLF and
  // escapes. Each surviving run retains its own original start and end.
  const visible: Run[] = [];
  let i = 0;
  for (const run of runs) {
    let start = run.start;
    while (i < gaps.length) {
      const from = offsets?.[gaps[i].start] ?? gaps[i].start;
      const to = offsets?.[gaps[i].end] ?? gaps[i].end;
      if (from >= run.end) break;
      if (start < from) visible.push({ text: run.text.slice(start - run.start, from - run.start), start, end: from });
      start = Math.max(start, to);
      if (to > run.end) break;
      i++;
    }
    if (start < run.end) visible.push(start === run.start ? run : { text: run.text.slice(start - run.start), start, end: run.end });
  }
  return visible;
}

export function sourceBoundary(runs: Run[], index: number, preferNext: boolean) {
  let visible = 0;
  for (const run of runs) {
    const local = index - visible;
    if (local === 0) return run.start;
    if (local < run.text.length) return run.start + Math.min(local, run.end - run.start);
    if (local === run.text.length && !preferNext) return run.end;
    visible += run.text.length;
  }
  return runs.at(-1)?.end ?? 0;
}

export function visibleBoundary(runs: Run[], source: number) {
  let visible = 0;
  for (const run of runs) {
    if (source <= run.start) return visible;
    if (source < run.end) return visible + Math.min(source - run.start, run.text.length);
    visible += run.text.length;
  }
  return visible;
}

// Native caret deletion consumes one grapheme, including a complete CRLF.
const graphemes = new Intl.Segmenter();
export function deletionRange(text: string, at: number, backward: boolean) {
  const part = graphemes.segment(text).containing(backward ? at - 1 : at);
  return part ? { start: part.index, end: part.index + part.segment.length } : { start: at, end: at };
}
