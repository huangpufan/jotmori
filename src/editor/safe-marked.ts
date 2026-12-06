import { ContainerPrefix, matchFence, maxContainerDepth, validFenceOpening } from './prefix';
import { Lexer, marked, Tokenizer, type Renderer, type Links, type Token, type TokensList } from 'marked';

type Gap = { start: number; end: number };
// A document's reference table already travels with every source-to-caret
// projection. Keep its paragraph padding there by identity, outside link names.
const paragraphGaps = new WeakMap<Links, Map<string, Gap[]>>();

export function omittedParagraphPadding(links: Links, source: string) {
  return paragraphGaps.get(links)?.get(source);
}

function normalizeParagraphs(tokens: TokensList) {
  marked.walkTokens(tokens, paragraph => {
    if (paragraph.type !== 'paragraph') return;
    const source: string = paragraph.text;
    if (!/(?:^[ \t]|\n[ \t]|[ \t](?:\n|$))/.test(source)) return;
    const gaps: Gap[] = [];
    // Work on inline text after reference resolution. Other tokens (br,
    // codespan, HTML, destinations) keep their original syntax and payload.
    const visit = (children: Token[], at: number) => {
      for (const child of children) {
        if (child.type === 'text' && child.raw === child.text && !child.escaped) {
          child.text = child.raw.replace(/[ \t]+/g, (spaces, offset: number) => {
            const start = at + offset, end = start + spaces.length;
            // Retain the whitespace-only final line inside a container. Its
            // editable leaf owns those columns and the preceding soft break.
            if (start && source[start - 1] === '\n' && end === source.length) return spaces;
            const lineEdge = start === 0 || end === source.length || source[start - 1] === '\n' || source[end] === '\n';
            if (!lineEdge || source.slice(start, end) !== spaces) return spaces;
            gaps.push({ start, end });
            return '';
          });
        } else if ((child.type === 'em' || child.type === 'strong' || child.type === 'del') && child.tokens) {
          visit(child.tokens, at + (child.raw.length - child.text.length) / 2);
        } else if ((child.type === 'link' || child.type === 'image') && child.tokens) {
          const label = child.type === 'image' ? 2 : 1;
          if (child.raw[label - 1] === '[' && child.raw.startsWith(child.text, label)) visit(child.tokens, at + label);
        }
        at += child.raw.length;
      }
    };
    visit(paragraph.tokens!, 0);
    if (!gaps.length) return;
    let from = 0;
    paragraph.text = '';
    for (const gap of gaps) {
      paragraph.text += source.slice(from, gap.start);
      from = gap.end;
    }
    paragraph.text += source.slice(from);
    let bySource = paragraphGaps.get(tokens.links);
    if (!bySource) paragraphGaps.set(tokens.links, bySource = new Map());
    bySource.set(source, gaps);
  });
  return tokens;
}

// Marked exposes its standalone lexer separately from parse's hook pipeline.
// Both consumers need the same completed block tree and reference definitions.
marked.lexer = (source, options) => normalizeParagraphs(Lexer.lex(source, options));

// Marked has already validated the complete link before we read its destination
// capture. Decode while Markdown escapes are still distinguishable. Protect an
// ampersand in the result from a second entity expansion in the HTML renderer.
function destination(raw: string, tokenizer: Tokenizer) {
  const value = raw.replace(tokenizer.rules.other.hrefBrackets, '$1');
  const reference = /\\([!-/:-@\[-`{-~])|&(?:#[0-9]{1,7}|#[xX][\da-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]*);/g;
  let template: HTMLTemplateElement | undefined;
  return value.replace(reference, (ref, escaped: string | undefined) => {
    if (escaped) return escaped === '&' ? '&amp;' : escaped;
    if (typeof document === 'undefined') return ref;
    template ??= document.createElement('template');
    template.innerHTML = '<i title="' + ref + '">';
    return template.content.firstElementChild!.getAttribute('title')!.replaceAll('&', '&amp;');
  });
}

// Container lexing strips the last physical newline. Supply it only to the
// HTML renderer, keeping the lexer tree available for physical source mapping.
function containerHTML(renderer: Renderer, tokens: Token[]) {
  const html = renderer.parser.parse(tokens);
  return tokens.at(-1)?.type === 'html' && !html.endsWith('\n') ? html + '\n' : html;
}

marked.use({ renderer: {
  blockquote({ tokens }) {
    return '<blockquote>\n' + containerHTML(this, tokens) + '</blockquote>\n';
  },
  listitem({ tokens }) {
    return (tokens[0]?.type === 'html' ? '<li>\n' : '<li>') + containerHTML(this, tokens) + '</li>\n';
  },
}, hooks: {
  provideLexer(block) {
    return (block ?? this.block) ? marked.lexer : Lexer.lexInline;
  },
}, tokenizer: {
  link(src) {
    const token = Tokenizer.prototype.link.call(this, src);
    if (token?.href.includes('&')) {
      const raw = this.rules.inline.link.exec(token.raw)![2];
      token.href = destination(raw, this);
    }
    return token;
  },
  def(src) {
    const token = Tokenizer.prototype.def.call(this, src);
    if (token?.href.includes('&')) token.href = destination(this.rules.block.def.exec(token.raw)![2], this);
    return token;
  },
} });

// Marked re-lexes a dedented copy at each container level and searches the
// remaining inline text for closing emphasis delimiters. Bound those two
// shapes before entering the synchronous lexer on the WebView thread.
const maxOpeners = 128;

export function exceedsPreviewBudget(source: string) {
  if (source.length < maxContainerDepth) return false;
  // A quote consumes a marker on every fenced line. A list item consumes
  // continuation columns measured from its parent (tabs use four-column stops).
  const containers: ('quote' | number)[] = [];
  const listMarker = /(?:[-+*]|\d{1,9}[.)])(?=[ \t])/y;
  const skipLine = /[^\r\n]*(?:\r\n?|\n|$)/y;
  const syntax = /[\r\n*_]/g;
  const whitespace = /\s/;
  const punctuation = /[\p{P}\p{S}]/u;
  let openers = 0;
  let fence = '';
  let paragraph = false;
  let pos = 0;
  const prefix = new ContainerPrefix();
  while (pos < source.length) {
    const lineStart = pos;
    let base = 0, depth = 0;
    prefix.reset(source, pos);
    for (;;) {
      const container = containers[depth];
      const { pos, column } = prefix;
      const indent = column - base;
      if (typeof container === 'number' && indent >= container) {
        base += container;
        depth++;
        continue;
      }
      const blank = pos === source.length || source[pos] === '\n' || source[pos] === '\r';
      if (blank && typeof container === 'number') break;
      const quote = indent < 4 && source[pos] === '>';
      if (container !== undefined && !(quote && container === 'quote')) {
        containers.length = depth;
        fence = '';
      }
      // Inside code only its existing container prefixes have meaning.
      if (blank || indent >= 4 || (fence && depth === containers.length)) break;
      if (quote) {
        containers[depth] = 'quote';
        base = prefix.quoteBase();
      } else {
        listMarker.lastIndex = pos;
        const marker = listMarker.exec(source);
        if (!marker || (paragraph && /^\d/.test(marker[0]) && parseInt(marker[0], 10) !== 1)) break;
        const content = prefix.listBase(marker[0].length);
        containers[depth] = content - base;
        base = content;
      }
      if (!(quote && container === 'quote')) {
        openers = 0;
        paragraph = false;
      }
      if (++depth > maxContainerDepth) return true;
    }

    pos = prefix.pos;
    const indented = prefix.column - base >= 4;
    if (!indented && (source[pos] === '`' || source[pos] === '~')) {
      const match = matchFence(source, pos);
      if (match && (fence || validFenceOpening(match))) {
        if (!fence) fence = match[1];
        else if (match[1].startsWith(fence) && /^[ \t]*$/.test(match[2])) fence = '';
        paragraph = false;
        openers = 0;
        pos += match[0].length;
        continue;
      }
    }
    if (pos === source.length || source[pos] === '\r' || source[pos] === '\n') {
      paragraph = false;
      openers = 0;
    } else if (fence || (indented && !paragraph)) {
      skipLine.lastIndex = pos;
      skipLine.test(source);
      pos = skipLine.lastIndex;
      continue;
    } else {
      paragraph = true;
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
