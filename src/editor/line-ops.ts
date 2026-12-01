import type { Selection } from '../history';
import { exceedsPreviewBudget } from './safe-marked';
import type { EditorCommand } from './types';

export function lineStart(text: string, position: number) {
  while (position > 0 && text[position - 1] !== '\r' && text[position - 1] !== '\n') position--;
  return position;
}

export function lineEnd(text: string, position: number) {
  const next = text.slice(position).search(/[\r\n]/);
  return next === -1 ? text.length : position + next;
}

export function splice(text: string, from: number, to: number, inserted: string, inputType: string,
  start = from + inserted.length, end = start, direction: Selection['direction'] = 'none'): EditorCommand {
  return { text: text.slice(0, from) + inserted + text.slice(to), selection: { start, end, direction }, inputType };
}

export function lineEnding(text: string, end: number) {
  return text.slice(end, end + 2).match(/^(?:\r\n|[\r\n])/)?.[0] ?? '';
}

export function nearbyEnding(text: string, from: number, to: number) {
  return lineEnding(text, to) || text.slice(Math.max(0, from - 2), from).match(/(?:\r\n|[\r\n])$/)?.[0] || '\n';
}

export type LineAction = 'up' | 'down' | 'duplicate' | 'delete' | 'task' | number;
const listMarker = /^([ \t]*)(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/;
const indent = (s: string) => {
  let col = 0;
  for (const ch of s) {
    if (ch !== '\t' && ch !== ' ') break;
    col += ch === '\t' ? 4 - col % 4 : 1;
  }
  return col;
};

function subtreeEnd(text: string, from: number) {
  let end = lineEnd(text, from);
  const line = text.slice(from, end);
  if (!listMarker.test(line)) return end;
  const depth = indent(line);
  let scan = end;
  while (scan < text.length) {
    const start = scan + lineEnding(text, scan).length;
    scan = lineEnd(text, start);
    const next = text.slice(start, scan);
    if (!next.trim()) continue;
    if (indent(next) <= depth) break;
    end = scan;
  }
  return end;
}

function previousLine(text: string, from: number) {
  const end = from - (text.slice(from - 2, from) === '\r\n' ? 2 : 1);
  return { start: lineStart(text, end), end };
}

export function lineCommand(text: string, selection: Selection, action: LineAction): EditorCommand | null {
  const point = selection.direction === 'backward' ? selection.start : selection.end;
  const from = lineStart(text, point), to = lineEnd(text, point);
  const line = text.slice(from, to);
  const ending = nearbyEnding(text, from, to);
  const kind = 'insertReplacementText';
  if (action === 'duplicate') {
    const caret = to + ending.length + point - from;
    return splice(text, to, to, ending + line, kind, caret);
  }
  if (action === 'delete') {
    const next = to + lineEnding(text, to).length;
    const start = to === text.length && from ? previousLine(text, from).end : from;
    return splice(text, start, next, '', kind, start);
  }
  if (action === 'up' || action === 'down') {
    const end = subtreeEnd(text, from);
    let left = from, leftEnd = end, right = from, rightEnd = end;
    if (action === 'up') {
      if (!from) return null;
      const prev = previousLine(text, from);
      left = prev.start;
      leftEnd = prev.end;
      // Include the preceding sibling's descendants. Loose list separators
      // stay between siblings, including their original mixed line endings.
      if (listMarker.test(line)) {
        const depth = indent(line);
        let candidate = left;
        while (candidate) {
          const prior = text.slice(candidate, lineEnd(text, candidate));
          if (prior.trim() && indent(prior) <= depth) break;
          candidate = previousLine(text, candidate).start;
        }
        const prior = text.slice(candidate, lineEnd(text, candidate));
        if (listMarker.test(prior) && indent(prior) === depth) {
          left = candidate;
          leftEnd = subtreeEnd(text, left);
        }
      }
    } else {
      if (end === text.length) return null;
      right = end + lineEnding(text, end).length;
      if (listMarker.test(line)) {
        let candidate = right;
        while (candidate < text.length) {
          const to = lineEnd(text, candidate), next = text.slice(candidate, to);
          if (next.trim()) {
            if (listMarker.test(next) && indent(next) === indent(line)) right = candidate;
            break;
          }
          candidate = to + lineEnding(text, to).length;
        }
      }
      rightEnd = subtreeEnd(text, right);
    }
    const shift = action === 'up' ? left - from : rightEnd - leftEnd;
    const within = (at: number) => Math.min(end, Math.max(from, at)) + shift;
    const replacement = text.slice(right, rightEnd) + text.slice(leftEnd, right) + text.slice(left, leftEnd);
    return splice(text, left, rightEnd, replacement, kind, within(selection.start), within(selection.end), selection.direction);
  }
  if (exceedsPreviewBudget(text)) return null;
  const prefix = line.match(/^[ \t]*(?:>[ \t]*)*/)![0];
  const at = from + prefix.length, content = line.slice(prefix.length);
  let removed = '', added = '';
  if (action === 'task') {
    const marker = listMarker.exec(content)?.[0] ?? '';
    const bullet = marker ? marker.replace(/(\S)$/, '$1 ') : '- ';
    const check = marker && /^\[([ xX])\](?=\s|$)/.exec(content.slice(marker.length));
    removed = marker + (check ? check[0] : '');
    added = check ? marker + (check[1] === ' ' ? '[x]' : '[ ]') : bullet + '[ ] ';
  } else {
    const heading = /^(#{1,6})(?:[ \t]+|$)/.exec(content);
    removed = heading?.[0] ?? '';
    added = action && heading?.[1].length !== action ? '#'.repeat(action) + ' ' : '';
  }
  if (added === removed) return null;
  const map = (i: number) => i < at ? i : Math.max(at + added.length, i + added.length - removed.length);
  return splice(text, at, at + removed.length, added, kind, map(selection.start), map(selection.end), selection.direction);
}

// The first code line can begin after a hidden container prefix. Subsequent
// lines share the textarea and include their original quote/list spelling.
export function codeCommand(text: string, selection: Selection, leafStart: number, continuation: string, key: 'Enter' | 'Tab', shift: boolean) {
  const from = lineStart(text, selection.start);
  const firstEnd = lineEnd(text, selection.start);
  const bodyStart = (start: number, end: number) => {
    const line = text.slice(start, end);
    let hidden = 0;
    if (continuation && line.startsWith(continuation)) hidden = continuation.length;
    else if (continuation.includes('>')) hidden = line.match(/^(?:[ \t]*> ?)+/)?.[0].length ?? 0;
    return Math.max(leafStart, start + hidden);
  };
  if (key === 'Enter') {
    const body = bodyStart(from, firstEnd);
    const indent = text.slice(body, selection.start).match(/^[ \t]*/)![0];
    return splice(text, selection.start, selection.end, nearbyEnding(text, from, firstEnd) + continuation + indent, 'insertParagraph');
  }
  let lastPoint = Math.max(selection.start, selection.end - 1);
  if (text[lastPoint] === '\n' && text[lastPoint - 1] === '\r') lastPoint--;
  const last = lineEnd(text, lastPoint);
  const parts: string[] = [];
  let start = selection.start, end = selection.end;
  for (let row = from; row <= last;) {
    const to = lineEnd(text, row), eol = lineEnding(text, to);
    const at = bodyStart(row, to);
    const remove = shift ? text.slice(at, to).match(/^(?: {1,2}|\t)/)?.[0].length ?? 0 : 0;
    const insert = shift ? '' : '  ';
    const adjust = (offset: number) => offset < at ? 0 : insert.length - Math.min(remove, offset - at);
    start += adjust(selection.start);
    end += adjust(selection.end);
    parts.push(text.slice(row, at), insert, text.slice(at + remove, to));
    if (to >= last) break;
    parts.push(eol);
    row = to + eol.length;
  }
  const replacement = parts.join('');
  if (replacement === text.slice(from, last)) return null;
  return splice(text, from, last, replacement, shift ? 'formatOutdent' : 'formatIndent', start, end, selection.direction);
}
