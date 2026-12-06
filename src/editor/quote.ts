import { element, setLabel } from './dom';
import { nextColumn } from './prefix';
import { lineStart } from './line-ops';
import { translate } from '../i18n';
import type { Token, Tokens } from 'marked';
import type { Mark } from './types';
import { sanitizedFragment } from './html';

type Line = { start: number; text: string; leading?: string; trailing?: string };
type MarkBlock = (wrapper: HTMLElement, token: Token, mark: Mark) => void;

// A source blank line owns its whitespace, excluding either adjacent newline.
export function blankLine(text: string, start: number, mark: Mark) {
  const line = element('div', 'markdown-blank-line', text);
  mark(line, start, start + text.length);
  setLabel(line, translate(document.documentElement.lang === 'en-US' ? 'en-US' : 'zh-CN', 'editBlankLine'));
  return line;
}

// Split the parser's existing inline tree so formatting and links can span a source newline.
function renderedLines(nodes: NodeListOf<ChildNode>): DocumentFragment[] {
  const lines = [document.createDocumentFragment()];
  for (const node of nodes) {
    if (node instanceof HTMLBRElement) {
      lines.push(document.createDocumentFragment());
    } else if (node instanceof Text) {
      node.data.split('\n').forEach((part, i) => {
        if (i) lines.push(document.createDocumentFragment());
        lines.at(-1)!.append(part);
      });
    } else if (node instanceof HTMLElement) {
      renderedLines(node.childNodes).forEach((children, i) => {
        if (i) lines.push(document.createDocumentFragment());
        const copy = node.cloneNode(false);
        copy.appendChild(children);
        lines.at(-1)!.append(copy);
      });
    }
  }
  return lines;
}

export function markInlineLines(target: HTMLElement, source: Line[], mark: Mark, synthetic = false) {
  const first = source[0], last = source.at(-1)!;
  if (source.length > 1) {
    const displayed = renderedLines(target.childNodes);
    // Keep parser-generated whitespace and hard breaks outside trimmed leaves.
    // A heading may contain one emphasis/link across lines. Keep that subtree
    // intact and let its inline runs project the complete source in that case.
    const padded = source.some(line => line.leading || line.trailing);
    if (padded && displayed.length === source.length) {
      if ([...target.children].some(el => el.textContent?.includes('\n') || el.querySelector('br'))) {
        mark(target, first.start, last.start + last.text.length);
        return;
      }
      const breaks = [...target.childNodes].flatMap(node => node instanceof HTMLBRElement ? [node] :
        Array.from({ length: (node.textContent?.split('\n').length ?? 1) - 1 }, () => document.createTextNode('\n') as Node));
      const nodes: Node[] = [];
      displayed.forEach((fragment, i) => {
        const { start, text, leading, trailing } = source[i];
        if (i) nodes.push(breaks[i - 1]);
        const head = fragment.firstChild;
        if (leading && head instanceof Text && head.data.startsWith(leading)) {
          head.deleteData(0, leading.length); nodes.push(document.createTextNode(leading));
        }
        const tail = fragment.lastChild;
        const after = trailing && tail instanceof Text && tail.data.endsWith(trailing) ? trailing : '';
        if (after && tail instanceof Text) tail.deleteData(tail.length - after.length, after.length);
        const span = element('span');
        span.append(fragment); mark(span, start, start + text.length);
        nodes.push(span);
        if (after) nodes.push(document.createTextNode(after));
      });
      target.replaceChildren(...nodes);
      if (synthetic) target.replaceWith(...target.childNodes);
      return;
    }
    if (displayed.length === source.length) {
      target.replaceChildren(...source.map((line, i) => {
        const span = element('span', 'markdown-line');
        span.append(displayed[i]);
        mark(span, line.start, line.start + line.text.length);
        return span;
      }));
      if (synthetic) target.replaceWith(...target.childNodes);
      return;
    }
  }
  // Inline HTML can introduce a visible break without a source newline.
  mark(target, first.start, last.start + last.text.length);
}

export const blockSelectors: Record<string, string> = {
  paragraph: 'p', blockquote: 'blockquote', list: 'ul,ol', code: 'pre',
  heading: 'h1,h2,h3,h4,h5,h6', table: 'table', hr: 'hr',
};

// Marked gives container children their own dedented source. Align each line
// once, including virtual columns where a container consumed part of a tab.
export function containerOffsets(raw: string, body: string, prefix: (line: string, row: number) => number) {
  const physical = raw.split('\n'), offsets: number[] = [];
  let start = 0;
  body.split('\n').forEach((text, row) => {
    const line = physical[row] ?? '';
    const min = prefix(line, row);
    const indent = text.match(/^[ \t]*/)![0];
    const at = min + (line.slice(min).match(/^[ \t]*/)![0].length);
    if (line.slice(min, at).endsWith(indent)) {
      for (let i = 0; i < indent.length; i++) offsets.push(start + at - indent.length + i);
    } else {
      const columns = [0];
      for (let i = 0; i < at; i++) {
        const col = columns[i];
        columns.push(nextColumn(col, line[i]));
      }
      // Nonliteral indentation in Marked's child source is expanded to spaces.
      let i = min;
      for (let col = columns[at] - indent.length; col < columns[at]; col++) {
        while (i < at && columns[i] < col) i++;
        offsets.push(start + i);
      }
    }
    for (let i = 0; i <= text.length - indent.length; i++) offsets.push(start + at + i);
    start += line.length + 1;
  });
  return offsets;
}

// The parser strips outer containers before lexing a fence. Recover their
// continuation spelling from the physical opening line, including fence indent.
export function fenceContinuation(source: string, body: number, delimiter: string, onOpening = false) {
  const row = lineStart(source, body);
  if (!row && !onOpening) return '';
  const end = onOpening ? body : row - (source.slice(row - 2, row) === '\r\n' ? 2 : 1);
  const opening = source.slice(lineStart(source, end), end);
  const fence = opening.indexOf(delimiter);
  return opening.slice(0, Math.max(0, fence))
    .replace(/(?:[-+*]|\d+[.)])(?=[ \t])/g, marker => ' '.repeat(marker.length));
}

// Consume raw siblings too. A later Markdown paragraph/heading can have the
// same tag name as an earlier raw HTML child in this container.
export function consumeRawBlock(children: HTMLElement[], html: string) {
  const fragment = sanitizedFragment(html);
  for (const root of fragment.children) {
    const i = children.findIndex(el => el.tagName === root.tagName ||
      (el.tagName === 'SPAN' && el.firstElementChild?.tagName === root.tagName));
    if (i < 0) continue;
    const child = children.splice(0, i + 1)[i];
    if (child.tagName === 'SPAN' && child.tagName !== root.tagName) child.replaceWith(...child.childNodes);
  }
}

export function markChildBlock(target: HTMLElement, token: Token, mark: Mark, markBlock: MarkBlock) {
  const wrapper = element('div');
  target.replaceWith(wrapper);
  wrapper.append(target);
  markBlock(wrapper, token, mark);
  wrapper.replaceWith(target);
}

export function markQuote(quote: HTMLElement, token: Tokens.Blockquote, mark: Mark, markBlock: MarkBlock) {
  const { raw, text: body } = token;
  const callout = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i.exec(body);
  if (callout) quote.dataset.callout = callout[1].toLowerCase();
  const offsets = containerOffsets(raw, body, line => line.match(/^ {0,3}>/)?.[0].length ?? 0);
  const children = [...quote.children] as HTMLElement[];
  const original: Mark = (el, start, end) => mark(el, offsets[start], offsets[end]);
  const blanks = [...body.matchAll(/^[ \t]*$/gm)];
  let cursor = 0, consumed = 0, blank = 0;
  const insertBlanks = (until: number, before: HTMLElement | null) => {
    while (blank < blanks.length && blanks[blank].index < until) {
      const { index, 0: text } = blanks[blank++];
      if (index >= consumed) quote.insertBefore(blankLine(text, index, original), before);
    }
  };
  for (const child of token.tokens) {
    if (child.type === 'space') continue;
    // The list lexer may append a synthetic newline after trimming marker padding.
    const physical = child.type === 'list' ? child.raw.trimEnd() : child.raw;
    const at = body.indexOf(physical, cursor);
    if (at < 0) continue;
    cursor = at + physical.length;
    const selector = blockSelectors[child.type];
    const index = selector ? children.findIndex(el => el.matches(selector)) : -1;
    const target = index >= 0 ? children.splice(0, index + 1)[index] : undefined;
    insertBlanks(at, target ?? children[0] ?? null);
    consumed = cursor;
    if (child.type === 'html') consumeRawBlock(children, child.raw);
    if (!target) continue;
    if (child.type === 'paragraph') {
      let pos = at;
      const displayLines = child.text.split('\n');
      const lines = child.raw.replace(/\n+$/, '').split('\n').map((line, row) => {
        const displayed = displayLines[row] ?? line;
        const indent = line.endsWith(displayed) ? line.length - displayed.length : 0;
        const start = offsets[pos + indent], end = offsets[pos + line.length];
        pos += line.length + 1;
        const text = raw.slice(start, end);
        const leading = displayed.endsWith(text) ? displayed.slice(0, displayed.length - text.length) : '';
        return { start, text, leading };
      });
      markInlineLines(target, lines, mark);
    } else {
      markChildBlock(target, child, (el, from, to) => original(el, at + from, at + to), markBlock);
    }
  }
  insertBlanks(body.length + 1, null);
}
