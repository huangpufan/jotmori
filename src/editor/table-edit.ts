import { lineStart, lineEnd, lineEnding, nearbyEnding, splice } from './line-ops';

// Marked treats an escaped pipe as cell content. Keep the original spelling
// and offsets, including the padding surrounding an empty cell.
export function tablePieces(line: string) {
  const row = line.trimEnd();
  const pieces = [...row.matchAll(/((?:\\.|[^|\\]|\\$)*)(?:\||$)/g)].filter(m => m[0].length);
  const opening = row.trimStart().startsWith('|');
  if (opening) pieces.shift();
  const last = pieces.at(-1);
  const closing = !!last && last[0].length > last[1].length;
  const insertion = row.length - Number(closing);
  return { pieces, opening, closing, insertion };
}

export function tableCell(parts: ReturnType<typeof tablePieces>, index: number) {
  const { pieces, opening, closing, insertion } = parts;
  const piece = pieces[index];
  if (piece) {
    const raw = piece[1], content = raw.trim();
    const padding = content ? raw.length - raw.trimStart().length : Math.ceil(raw.length / 2);
    const start = piece.index + padding;
    return { start, end: start + content.length };
  }
  const separator = closing ? '| ' : opening && !pieces.length ? ' ' : ' | ';
  const padding = { before: separator + '| '.repeat(index - pieces.length), after: closing ? ' ' : '' };
  return { start: insertion, end: insertion, padding };
}

// The caller supplies a physical row (the delimiter for a header-only table).
export function insertTableRow(text: string, point: number, columns: number, column = 0, stylePoint = point) {
  if (columns < 1 || column < 0 || column >= columns) return null;
  const from = lineStart(text, point), end = lineEnd(text, point);
  const row = text.slice(lineStart(text, stylePoint), lineEnd(text, stylePoint));
  const prefix = row.match(/^[ \t]*(?:>[ \t]*)*/)![0];
  const style = tablePieces(row.slice(prefix.length));
  const left = style.opening || columns === 1 ? '|' : '';
  const right = style.closing || columns === 1 ? '|' : '';
  const nl = nearbyEnding(text, from, end);
  const emptyRow = left + Array(columns).fill('  ').join('|') + right;
  const inserted = nl + prefix + emptyRow;
  const caret = end + nl.length + prefix.length + tableCell(tablePieces(emptyRow), column).start;
  return splice(text, end, end, inserted, 'insertReplacementText', caret);
}

// Offsets refer to the same source. A standalone table starts at zero.
export function deleteTableRow(text: string, point: number, headerPoint = 0) {
  const start = lineStart(text, point), end = lineEnd(text, point);
  const headerEnd = lineEnd(text, headerPoint);
  const delimiterEnd = lineEnd(text, headerEnd + lineEnding(text, headerEnd).length);
  if (start <= delimiterEnd) return null;
  const next = lineEnding(text, end);
  if (next) return splice(text, start, end + next.length, '', 'deleteContent');
  const previous = text.slice(Math.max(0, start - 2), start).match(/(?:\r\n|[\r\n])$/)?.[0] ?? '';
  return splice(text, start - previous.length, end, '', 'deleteContent');
}

export function toggleAlignment(text: string, delimiterPoint: number, column: number, centerFirst = false) {
  const start = lineStart(text, delimiterPoint), end = lineEnd(text, delimiterPoint);
  const row = text.slice(start, end);
  const prefix = row.match(/^[ \t]*(?:>[ \t]*)*/)![0].length;
  const { pieces } = tablePieces(row.slice(prefix).trimEnd());
  const cell = pieces[column];
  if (!cell) return null;
  const alignment = /^(\s*)(:?)(-+)(:?)(\s*)$/.exec(cell[1]);
  if (!alignment) return null;
  const [, pad, left, dashes, right] = alignment;
  const at = start + prefix + cell.index + pad.length;
  const order = centerFirst ? ['-', ':-:', '-:', ':-'] : ['-', ':-', ':-:', '-:'];
  const next = order[(order.indexOf(left + '-' + right) + 1) % order.length].replace('-', dashes);
  return splice(text, at, at + left.length + dashes.length + right.length, next, 'insertReplacementText');
}
