import { marked, type Token } from 'marked';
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
  return visit(marked.lexer(source), source, 0);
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

export function indentList(text: string, selection: Selection, dedent = false): EditorCommand | null {
  const from = lineStart(text, selection.start);
  let last = Math.max(selection.start, selection.end - 1);
  if (text[last] === '\n' && text[last - 1] === '\r') last--;
  const to = lineEnd(text, last);
  const lines = text.slice(from, to).split(/(\r\n|[\r\n])/);
  if (touchesFence(text, from, last)) return null;
  let at = from, start = selection.start, end = selection.end;
  const adjust = (point: number, removed: number, added: number) =>
    point < at ? 0 : added - Math.min(removed, point - at);
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i];
    if (!listPrefix.test(line)) return null;
    const removed = dedent ? (/^(?: {1,2}|\t)/.exec(line)?.[0].length ?? 0) : 0;
    const added = dedent ? '' : '  ';
    start += adjust(selection.start, removed, added.length);
    end += adjust(selection.end, removed, added.length);
    lines[i] = added + line.slice(removed);
    at += line.length + (lines[i + 1]?.length ?? 0);
  }
  const replacement = lines.join('');
  if (replacement === text.slice(from, to)) return null;
  return splice(text, from, to, replacement, dedent ? 'formatOutdent' : 'formatIndent', start, end, selection.direction);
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
