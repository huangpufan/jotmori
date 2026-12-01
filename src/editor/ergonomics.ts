import type { Token } from 'marked';
import { safeMarkedLexer } from './safe-marked';
import type { EditorState, Selection } from '../history';
import { isSafeExternalUrl } from './links';

export type EditorCommand = EditorState & { inputType: string };
const listPrefix = /^([ \t]*)([-*+]|(\d{1,9})([.)]))([ \t]+)(?:\[([ xX])\]([ \t]+|$))?/;
const quotePrefix = /^[ \t]*(?:>[ \t]*)+/;

function lineStart(text: string, position: number) {
  const before = text.slice(0, position);
  return Math.max(before.lastIndexOf('\n'), before.lastIndexOf('\r')) + 1;
}

function lineEnd(text: string, position: number) {
  const next = text.slice(position).search(/[\r\n]/);
  return next === -1 ? text.length : position + next;
}

// Marked already handles matching fence lengths and quote/list container boundaries.
// Its container tokens preserve physical line counts while stripping indentation.
function touchesFence(text: string, start: number, end: number) {
  if (!/`{3}|~{3}/.test(text)) return false;
  const source = text.replace(/\r\n?/g, '\n');
  const rowAt = (s: string) => s.split('\n').length - 1;
  const first = rowAt(text.slice(0, start).replace(/\r\n?/g, '\n'));
  const last = first + rowAt(text.slice(start, end).replace(/\r\n?/g, '\n'));
  function visit(tokens: Token[], parent: string, row: number): boolean {
    let cursor = 0;
    for (const token of tokens) {
      const at = parent.indexOf(token.raw, cursor);
      if (at < 0) continue;
      row += rowAt(parent.slice(cursor, at));
      if (row > last) break;
      const height = rowAt(token.raw);
      if (row + height >= first) {
        if (token.type === 'code' && /^ {0,3}(?:`{3,}|~{3,})/.test(token.raw) &&
            row + rowAt(token.raw.replace(/\n+$/, '')) >= first) return true;
        if (token.type === 'list' && visit(token.items, token.raw, row)) return true;
        if ((token.type === 'blockquote' || token.type === 'list_item') && visit(token.tokens ?? [], token.text, row)) return true;
      }
      cursor = at + token.raw.length;
      row += height;
    }
    return false;
  }
  const tokens = safeMarkedLexer(source);
  return !tokens || visit(tokens, source, 0);
}

function splice(text: string, from: number, to: number, inserted: string, inputType: string,
  start = from + inserted.length, end = start, direction: Selection['direction'] = 'none'): EditorCommand {
  return { text: text.slice(0, from) + inserted + text.slice(to), selection: { start, end, direction }, inputType };
}

export function smartEnter(text: string, selection: Selection): EditorCommand | null {
  const { start, end } = selection;
  const from = lineStart(text, start), to = lineEnd(text, start);
  if (end > to) return null;
  const line = text.slice(from, to);
  const list = listPrefix.exec(line);
  const prefix = list?.[0] ?? quotePrefix.exec(line)?.[0];
  if (!prefix || start < from + prefix.length || touchesFence(text, start, end)) return null;
  if (!(text.slice(from + prefix.length, start) + text.slice(end, to)).trim()) {
    return splice(text, from, to, '', 'insertParagraph');
  }
  const marker = list?.[3] ? String(Number(list[3]) + 1) + list[4] : list?.[2];
  const next = list ? list[1] + marker + list[5] + (list[6] === undefined ? '' : '[ ]' + (list[7] || ' ')) : prefix;
  const newline = text.slice(to).match(/^(\r\n|[\r\n])/)?.[0] ?? text.slice(0, from).match(/(\r\n|[\r\n])$/)?.[0] ?? '\n';
  return splice(text, start, end, newline + next, 'insertParagraph');
}

// Only remove syntax hidden before this leaf. A continuation paragraph has
// no marker of its own, even when an earlier line starts a list or quote.
export function unwrapPrefix(text: string, caret: number): EditorCommand | null {
  const from = lineStart(text, caret);
  const hidden = text.slice(from, caret);
  const marker = listPrefix.exec(hidden) ?? quotePrefix.exec(hidden) ?? /^[ \t]*#{1,6}[ \t]+/.exec(hidden);
  if (marker?.[0] !== hidden || touchesFence(text, caret, caret)) return null;
  return splice(text, from, caret, '', 'deleteContentBackward');
}

function columns(indent: string) {
  let n = 0;
  for (const ch of indent) n += ch === '\t' ? 4 - n % 4 : 1;
  return n;
}

// Indent selected lines as one group. Its destination is the preceding
// sibling's content column, or the enclosing item's marker column on outdent.
function indentWidth(lines: string[], first: RegExpExecArray, dedent: boolean) {
  const depth = columns(first[1]);
  const contentWidth = (m: RegExpExecArray) => {
    const afterMarker = columns(m[1] + m[2]);
    const padding = columns(m[1] + m[2] + m[5]) - afterMarker;
    return m[2].length + (padding > 4 ? 1 : padding);
  };
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.trim()) continue;
    const prior = listPrefix.exec(line);
    const level = columns(line.match(/^[ \t]*/)![0]);
    if (level > depth || (!prior && level > 0 && dedent)) continue;
    if (prior && level === depth && !dedent) return contentWidth(prior);
    if (prior && level < depth && dedent) return depth - level;
    if (prior && level < depth && first[3] && first[6] === undefined) {
      return Math.max(contentWidth(first), level + contentWidth(prior) - depth);
    }
    if (!prior || level < depth) break;
  }
  return contentWidth(first);
}

// Discard completed subtrees as the selection moves forward. Keep the nearest
// sibling or parent available for the next line, including lines just edited.
function precedingListItem(lines: string[], depth: number) {
  while (lines.length) {
    const line = lines[lines.length - 1];
    const marker = listPrefix.exec(line);
    if (marker && columns(marker[1]) <= depth) return marker;
    lines.pop();
    if (!marker && line.trim()) {
      depth = Math.min(depth, columns(line.match(/^[ \t]*/)![0]) - 1);
      if (depth < 0) {
        lines.length = 0;
        break;
      }
    }
  }
  return null;
}

export function indentList(text: string, selection: Selection, dedent = false): EditorCommand | null {
  const from = lineStart(text, selection.start);
  let last = Math.max(selection.start, selection.end - 1);
  if (text[last] === '\n' && text[last - 1] === '\r') last--;
  const to = lineEnd(text, last);
  const lines = text.slice(from, to).split(/(\r\n|[\r\n])/);
  const first = listPrefix.exec(lines[0]);
  if (!first || touchesFence(text, from, last)) return null;
  const preceding = text.slice(0, from).split(/\r\n|[\r\n]/);
  const width = indentWidth(preceding, first, dedent);
  let at = from, start = selection.start, end = selection.end;
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    const marker = listPrefix.exec(line);
    if (!marker) return null;
    const indent = marker[1];
    const target = Math.max(0, columns(indent) - width);
    let keep = indent.length;
    if (dedent) {
      let col = 0;
      keep = 0;
      for (const ch of indent) {
        col += ch === '\t' ? 4 - col % 4 : 1;
        if (col > target) break;
        keep++;
      }
    }
    const added = dedent ? '' : ' '.repeat(width);
    const newIndent = indent.slice(0, keep) + added;
    const depth = columns(newIndent);
    const prior = precedingListItem(preceding, depth);
    const digits = marker[3] ?? '';
    let number = digits;
    if (digits && marker[6] === undefined && prior) {
      const priorDepth = columns(prior[1]);
      if (!dedent && priorDepth < depth) number = '1';
      if (dedent && keep < indent.length && priorDepth === depth && prior[3]) number = String(Number(prior[3]) + 1);
    }
    const adjust = (point: number) => {
      if (point < at + keep) return 0;
      const offset = point - at - indent.length;
      if (offset < 0) return added.length - (point - at - keep);
      const digitDelta = offset >= digits.length ? number.length - digits.length : Math.min(0, number.length - offset);
      return newIndent.length - indent.length + digitDelta;
    };
    start += adjust(selection.start);
    end += adjust(selection.end);
    lines[i] = newIndent + number + line.slice(indent.length + digits.length);
    preceding.push(lines[i]);
    at += line.length + (lines[i + 1]?.length ?? 0);
  }
  const replacement = lines.join('');
  if (replacement === text.slice(from, to)) return null;
  return splice(text, from, to, replacement, dedent ? 'formatOutdent' : 'formatIndent', start, end, selection.direction);
}

export function blockPaste(text: string, selection: Selection, clipboard: string): string | null {
  if (!/[\r\n]/.test(clipboard)) return null;
  const pasted = clipboard.replace(/\r\n?/g, '\n');
  const blocks = safeMarkedLexer(pasted)?.filter(t => t.type !== 'space');
  if (!blocks || !blocks.some(t => !['paragraph', 'text'].includes(t.type)) ||
      (blocks.length === 1 && !(blocks[0].type === 'list' && blocks[0].items.length > 1)) ||
      touchesFence(text, selection.start, selection.end)) return null;
  const before = text.slice(0, selection.start), after = text.slice(selection.end);
  const lineBreaks = (s: string) => s.replace(/\r\n/g, '\n').length;
  const padding = (a: number, b: number) => '\n'.repeat(Math.max(0, 2 - a - b));
  const left = before && padding(lineBreaks(before.match(/[\r\n]*$/)![0]), pasted.match(/^\n*/)![0].length);
  const right = after && padding(pasted.match(/\n*$/)![0].length, lineBreaks(after.match(/^[\r\n]*/)![0]));
  return left + pasted + right;
}

export type InlineFormat = '**' | '*' | '`' | '~~';
export function toggleFormat(text: string, selection: Selection, marker: InlineFormat): EditorCommand {
  const { start, end, direction } = selection;
  const selected = text.slice(start, end), size = marker.length;
  const type = { '**': 'formatBold', '*': 'formatItalic', '`': 'insertReplacementText', '~~': 'formatStrikeThrough' }[marker];
  const wraps = (left: string, right: string) => left.endsWith(marker) && right.startsWith(marker) &&
    (marker !== '*' || (left.match(/\*+$/)![0].length % 2 === 1 && right.match(/^\*+/)![0].length % 2 === 1));
  if (wraps(text.slice(0, start), text.slice(end))) {
    return splice(text, start - size, end + size, selected, type, start - size, end - size, direction);
  }
  if (selected.length >= size * 2 && wraps(selected, selected)) {
    return splice(text, start, end, selected.slice(size, -size), type, start, end - 2 * size, direction);
  }
  return splice(text, start, end, marker + selected + marker, type, start + size, end + size, direction);
}

function linkLabel(text: string) { return text.replace(/[\\\[\]]/g, '\\$&'); }

export function insertLink(text: string, selection: Selection, pasted?: string): EditorCommand | null {
  const { start, end } = selection;
  if (pasted !== undefined && (start === end || !isSafeExternalUrl(pasted))) return null;
  const label = linkLabel(text.slice(start, end));
  const url = pasted?.replace(/[()<>]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase()) ?? 'https://';
  const replacement = '[' + label + '](' + url + ')';
  if (pasted !== undefined) return splice(text, start, end, replacement, 'insertFromPaste');
  const address = start + label.length + 3;
  return splice(text, start, end, replacement, 'insertLink', address, address + url.length);
}
