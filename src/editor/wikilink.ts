import { Lexer, marked, type Token } from 'marked';
import { sourceBoundary } from './offsets';
import { offsetRuns } from './selection-bridge';
import { safeMarkedLexer } from './safe-marked';

export interface LocalReference { kind: 'wiki' | 'tag'; value: string }

function* references(tokens: Token[]): Generator<{ ref: LocalReference; start: number; end: number }> {
  const pattern = /\[\[([^\[\]\r\n\u0000]+)\]\]|(?<![^\s\p{Ps}\p{Pi}"'])#([\p{L}\p{N}_/-]+)/gu;
  const text = inlineSource(tokens);
  const raw = tokens.map(token => token.raw).join('');
  for (const match of text.matchAll(pattern)) {
    const value = (match[1] ? raw.slice(match.index + 2, match.index + match[0].length - 2) : match[2]).trim();
    if (value) yield { ref: { kind: match[1] ? 'wiki' : 'tag', value },
      start: match.index, end: match.index + match[0].length };
  }
}

// Mask literal syntax at the original width, so ranges still address the source.
function inlineSource(tokens: Token[]): string {
  return tokens.map(token => {
    if (token.type === 'text') return token.raw;
    if (token.type === 'strong' || token.type === 'em' || token.type === 'del') {
      const width = (token.raw.length - token.text.length) / 2;
      return ' '.repeat(width) + inlineSource(token.tokens ?? []) + ' '.repeat(width);
    }
    return '\0'.repeat(token.raw.length);
  }).join('');
}

export function localReferences(source: string): LocalReference[] {
  const found: LocalReference[] = [];
  const collect = (tokens: Token[]) => {
    for (const { ref } of references(tokens)) found.push(ref);
  };
  marked.walkTokens(safeMarkedLexer(source) ?? [], token => {
    if (token.type === 'table') {
      for (const row of [token.header, ...token.rows]) for (const cell of row) collect(cell.tokens);
    } else if ((token.type === 'paragraph' || token.type === 'heading' || token.type === 'text') && token.tokens) {
      collect(token.tokens);
    }
  });
  return found;
}

// Summary titles retain the first line's Markdown heading markers.
export function wikiTitle(title: string) {
  const line = title.trim();
  return /^#{1,6}[ \t]/.test(line)
    ? line.replace(/^#{1,6}[ \t]+/, '').replace(/[ \t]+#+$/, '').trim() : line;
}

const fold = (text: string) => text.trim().toLowerCase().replaceAll('ς', 'σ');

export function resolveWikiTitle<T extends { title: string }>(target: string, notes: T[]) {
  return notes.find(note => fold(wikiTitle(note.title)) === fold(target));
}

export function hasBacklink(source: string, title: string) {
  const key = fold(wikiTitle(title));
  return localReferences(source).some(ref => ref.kind === 'wiki' && fold(ref.value) === key);
}

// Use glyph rectangles so a click in the empty margin still starts editing.
export function clickedReference(event: MouseEvent): LocalReference | undefined {
  if ((!event.ctrlKey && !event.metaKey) || event.button || event.shiftKey || event.altKey) return;
  const target = event.target;
  if (!(target instanceof Element) || target.closest('code,pre,a,button,input,textarea')) return;
  const leaf = target.closest<HTMLElement>('.markdown-leaf');
  if (!leaf || !leaf.closest('.markdown-document[data-mode="reading"]')) return;
  const caret = document.caretRangeFromPoint(event.clientX, event.clientY);
  const node = caret?.startContainer;
  if (!caret || !(node instanceof Text) || !leaf.contains(node)) return;
  const source = leaf.dataset.source;
  if (!source || (!source.includes('[[') && !source.includes('#'))) return;
  const glyph = document.createRange();
  for (const at of [caret.startOffset, caret.startOffset - 1]) {
    if (at < 0 || at >= node.length) continue;
    glyph.setStart(node, at);
    glyph.setEnd(node, at + 1);
    const r = glyph.getBoundingClientRect();
    if (event.clientX < r.left || event.clientX >= r.right || event.clientY < r.top || event.clientY >= r.bottom) continue;
    glyph.selectNodeContents(leaf);
    glyph.setEnd(node, at);
    const offset = sourceBoundary(offsetRuns(leaf, source, {}), glyph.toString().length, true);
    for (const { ref, start, end } of references(Lexer.lexInline(source))) {
      if (start <= offset && offset < end) return ref;
    }
  }
}
