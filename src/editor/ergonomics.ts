import { ContainerPrefix, matchFence, maxContainerDepth, nextColumn, validFenceOpening } from './prefix';
import { closeFence, wrapSelection } from './autopair';
import { insertTableRow } from './table-edit';
import { lineStart, lineEnd, nearbyEnding, splice, lineEnding, lineCommand, codeCommand, type LineAction } from './line-ops';
import { clipboardText } from './html';
import { deletionRange } from './offsets';
import type { SelectionBridge } from './selection-bridge';
import type { RenderTree } from './render-tree';
import type { CaretGeometry } from './caret-geometry';
import { Lexer, Tokenizer, type Token } from 'marked';
import { exceedsPreviewBudget, safeMarkedLexer } from './safe-marked';
import type { Selection } from '../history';
import { isSafeExternalUrl } from './links';

import type { EditMode, EditorCommand } from './types';
export type { EditorCommand } from './types';

const listPrefix = /^([ \t]*)([-*+]|(\d{1,9})([.)]))([ \t]+)(?:\[([ xX])\]([ \t]+|$))?/;
const quotePrefix = /^[ \t]*(?:>[ \t]*)+/;

// Scan physical lines through the selection. Container indentation is measured
// in columns, so a tab after a list marker counts from that marker's column.
export function touchesFence(text: string, start: number, end: number) {
  if (text[start] === '\n' && text[start - 1] === '\r') start++;
  if (text[end] === '\n' && text[end - 1] === '\r') end++;
  const lines = /([^\r\n]*)(?:\r\n?|\n|$)/gy;
  const containers: ('>' | number)[] = [];
  let fence = '', paragraph = false, htmlEnd: RegExp | undefined;
  let indented = false, table = false, previous = '';
  const rules = Lexer.rules.block.gfm;
  let pendingBlank = false;
  let at = 0;
  const prefix = new ContainerPrefix();
  while (at <= end || pendingBlank) {
    const match = lines.exec(text)!;
    const line = match[1];
    const selected = at <= end && at + line.length >= start;
    let base = 0, depth = 0;
    prefix.reset(line);
    while (depth < containers.length) {
      const { pos, column } = prefix;
      const container = containers[depth];
      if (container === '>' && column - base < 4 && line[pos] === '>') {
        base = prefix.quoteBase();
      } else if (typeof container === 'number' && (column >= base + container || pos === line.length)) {
        base += container;
      } else {
        // Plain text may lazily continue the preceding item's paragraph.
        if (paragraph && pos < line.length && !/^(?:[-*+>`~#]|\d+[.)]\s)/.test(line.slice(pos))) break;
        if (at > end) return false;
        pendingBlank = false;
        containers.length = depth;
        if (column - base < 4 && /^(?:[-*+]|\d+[.)])(?:\s|$)/.test(line.slice(pos))) paragraph = false;
        table = false;
        indented = false;
        fence = ''; htmlEnd = undefined;
        break;
      }
      depth++;
    }
    const blank = prefix.pos === line.length;
    // The GFM table rule knows which lines interrupt its body (including
    // indented code). Test just this row in an already-open two-column table.
    if (table) {
      const row = 'a|b\n-|-\n' + ' '.repeat(Math.max(0, prefix.column - base)) + line.slice(prefix.pos);
      table = !blank && !!rules.table.exec(row)?.[3];
      if (table) { at = lines.lastIndex; continue; }
    }
    // A selected blank belongs to indented code only when another code
    // line follows in the same containers. Resolve that one-line lookahead
    // with the same prefix scanner, including quoted and tabbed blanks.
    if (pendingBlank && !blank) {
      if (fence || prefix.column - base >= 4) return true;
      if (at > end) return false;
      pendingBlank = false;
    }
    if (htmlEnd) {
      if (htmlEnd.test(line.slice(prefix.pos))) htmlEnd = undefined;
    } else if (fence) {
      if (selected) {
        if (!blank || prefix.column > base) return true;
        pendingBlank = true;
      }
      const close = line.slice(prefix.pos).trimEnd();
      if (prefix.column - base < 4 && close.startsWith(fence) && (fence[0] === '`' ? /^`+$/.test(close) : /^~+$/.test(close))) fence = '';
    } else if (blank) {
      paragraph = false;
      if (indented && selected) pendingBlank = true;
    } else {
      indented = false;
      while (prefix.column - base < 4) {
        if (line[prefix.pos] === '>') {
          containers.push('>');
          base = prefix.quoteBase();
        } else {
          if (rules.hr.test(line.slice(prefix.pos))) break;
          const marker = /^(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$)/.exec(line.slice(prefix.pos));
          if (!marker || paragraph && /^\d/.test(marker[0]) && parseInt(marker[0]) !== 1) break;
          const next = prefix.listBase(marker[0].length);
          containers.push(next - base); base = next;
        }
        if (containers.length > maxContainerDepth) return true; // Same literal fallback as the block lexer.
        paragraph = false;
      }
      const body = line.slice(prefix.pos);
      if (prefix.column - base >= 4) {
        indented = !paragraph && !!body;
        if (indented && selected) return true;
      } else {
        const opening = matchFence(body, 0);
        if (opening && validFenceOpening(opening)) {
          if (selected) return true;
          fence = opening[1]; paragraph = false;
        } else if (body.startsWith('<') && rules.html.test(body) &&
            (!paragraph || rules.paragraph.exec('p\n' + body)?.[0] === 'p')) {
          const tag = /^<(script|pre|style|textarea)(?=[\s>])/i.exec(body)?.[1];
          const close = tag ? new RegExp('</' + tag + '>', 'i') : body.startsWith('<!--') ? /-->/ :
            body.startsWith('<?') ? /\?>/ : body.startsWith('<![CDATA[') ? /\]\]>/ : body.startsWith('<!') ? />/ : /^$/;
          if (!close.test(body)) htmlEnd = close;
          paragraph = false;
        } else {
          if (paragraph && /^[:| \t-]+$/.test(body) && /[|:]/.test(body)) {
            const tokenizer = new Tokenizer();
            new Lexer({ tokenizer, gfm: true });
            table = !!tokenizer.table(previous + '\n' + body);
          }
          const setext: boolean = paragraph && /^(?:=+|-+)[ \t]*$/.test(body);
          const definition: boolean = !paragraph && body[0] === '[' && rules.def.test(body);
          paragraph = !!body && !table && !definition && !setext && !rules.heading.test(body) && !rules.hr.test(body);
          previous = body;
        }
      }
    }
    if (lines.lastIndex <= at) break;
    at = lines.lastIndex;
  }
  return false;
}

export function smartEnter(text: string, selection: Selection): EditorCommand | null {
  const { start, end } = selection;
  const from = lineStart(text, start), to = lineEnd(text, start);
  if (end > to || exceedsPreviewBudget(text)) return null;
  const line = text.slice(from, to);
  if (/^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line)) return null;
  const quote = quotePrefix.exec(line)?.[0] ?? '';
  const list = listPrefix.exec(line.slice(quote.length));
  const prefix = quote + (list?.[0] ?? '');
  if (!prefix || start < from + prefix.length || touchesFence(text, start, end)) return null;
  if (!(text.slice(from + prefix.length, start) + text.slice(end, to)).trim()) {
    return splice(text, from, to, list ? quote : '', 'insertParagraph');
  }
  const marker = list?.[3] ? String(Number(list[3]) + 1) + list[4] : list?.[2];
  const next = list ? quote + list[1] + marker + list[5] + (list[6] === undefined ? '' : '[ ]' + (list[7] || ' ')) : prefix;
  const newline = nearbyEnding(text, from, to);
  return splice(text, start, end, newline + next, 'insertParagraph');
}

// Only remove syntax hidden before this leaf. A continuation paragraph has
// no marker of its own, even when an earlier line starts a list or quote.
export function unwrapPrefix(text: string, caret: number): EditorCommand | null {
  const from = lineStart(text, caret);
  if (from === caret || exceedsPreviewBudget(text) || touchesFence(text, caret, caret)) return null;
  const line = text.slice(from, lineEnd(text, caret));
  let start = 0, end = 0;
  while (from + end < caret) {
    const rest = line.slice(end);
    const prefix = listPrefix.exec(rest) ?? /^[ \t]*>[ \t]*/.exec(rest) ?? /^[ \t]*#{1,6}(?:[ \t]+|$)/.exec(rest);
    if (!prefix) return null;
    start = end;
    end += prefix[0].length;
  }
  return from + end === caret ? splice(text, from + start, caret, '', 'deleteContentBackward') : null;
}

function columns(indent: string) {
  let n = 0;
  for (const ch of indent) n = nextColumn(n, ch);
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
  if (!first || exceedsPreviewBudget(text) || touchesFence(text, from, last)) return null;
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
        col = nextColumn(col, ch);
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
  if (exceedsPreviewBudget(text)) return null;
  if (!/[\r\n]/.test(clipboard) && !/^ {0,3}(?:#{1,6}(?:[ \t]|$)|>|`{3,}|~{3,})/.test(clipboard)) return null;
  const pasted = clipboard.replace(/\r\n?/g, '\n');
  const blocks = safeMarkedLexer(pasted)?.filter(t => t.type !== 'space');
  if (!blocks?.length || touchesFence(text, selection.start, selection.end)) return null;
  if (blocks.length === 1) {
    const [block] = blocks;
    if (!['heading', 'blockquote', 'table'].includes(block.type) &&
        !(block.type === 'code' && block.codeBlockStyle !== 'indented') &&
        !(block.type === 'list' && block.items.length > 1)) return null;
  } else if (!blocks.some(t => !['paragraph', 'text'].includes(t.type))) return null;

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
  if (marker === '`') {
    const left = text.slice(0, start), right = text.slice(end);
    let longest = 0;
    for (const run of selected.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
    const ticks = '`'.repeat(longest + 1);
    const padding = selected.startsWith('`') || selected.endsWith('`') ||
      selected.startsWith(' ') && selected.endsWith(' ') ? ' ' : '';
    const open = ticks + padding, close = padding + ticks;
    if (left.endsWith(open) && right.startsWith(close)) {
      return splice(text, start - open.length, end + close.length, selected, type,
        start - open.length, end - open.length, direction);
    }
    // Preserve the existing shortcut for a selection spanning sibling code
    // spans. Their edge delimiters already participate in the formatting.
    const surrounded = left.endsWith('`') && right.startsWith('`');
    const candidate = surrounded ? '`' + selected + '`' : selected;
    const tokens = longest && candidate.startsWith('`') && candidate.endsWith('`') ? Lexer.lexInline(candidate) : [];
    if (!(tokens.length > 1 && tokens[0].type === 'codespan' && tokens.at(-1)?.type === 'codespan')) {
      if (!surrounded && tokens.length === 1 && tokens[0].type === 'codespan' && tokens[0].raw === selected) {
        const delim = /^`+/.exec(selected)![0].length;
        let payload = selected.slice(delim, -delim);
        if (payload.length >= 2 && payload.startsWith(' ') && payload.endsWith(' ') && /[^ ]/.test(payload)) {
          payload = payload.slice(1, -1);
        }
        return splice(text, start, end, payload, type, start, start + payload.length, direction);
      }
      return splice(text, start, end, open + selected + close, type, start + open.length, end + open.length, direction);
    }
  }
  const wraps = (left: string, right: string) => left.endsWith(marker) && right.startsWith(marker) &&
    (marker !== '*' || (left.match(/\*+$/)![0].length % 2 === 1 && right.match(/^\*+/)![0].length % 2 === 1));
  const singleSpan = (span: string) => {
    if (!span.slice(size, -size).includes(marker)) return true;
    const paragraph = safeMarkedLexer(span)?.[0];
    const token = paragraph?.type === 'paragraph' && paragraph.tokens?.[0];
    const kind = { '**': 'strong', '*': 'em', '`': 'codespan', '~~': 'del' }[marker];
    return token && token.type === kind && token.raw === span;
  };
  if (wraps(text.slice(0, start), text.slice(end)) && singleSpan(text.slice(start - size, end + size))) {
    return splice(text, start - size, end + size, selected, type, start - size, end - size, direction);
  }
  if (selected.length >= size * 2 && wraps(selected, selected) && singleSpan(selected)) {
    return splice(text, start, end, selected.slice(size, -size), type, start, end - 2 * size, direction);
  }
  return splice(text, start, end, marker + selected + marker, type, start + size, end + size, direction);
}

function linkLabel(text: string) { return text.replace(/[\\\[\]]/g, '\\$&'); }

function insideInlineCode(text: string, start: number, end: number) {
  let from = lineStart(text, start), to = lineEnd(text, end);
  for (let p: number, s: number; from > 0 && text.slice(s = lineStart(text, p = from - (text[from - 1] === '\n' && text[from - 2] === '\r' ? 2 : 1)), p).trim(); ) from = s;
  for (let s: number, e: number; to < text.length && text.slice(s = to + lineEnding(text, to).length, e = lineEnd(text, s)).trim(); ) to = e;
  const visit = (tokens: readonly Token[], parent: string, base: number): boolean => {
    let pos = 0;
    for (const token of tokens) {
      const at = parent.indexOf(token.raw, pos);
      if (at < 0) continue;
      pos = at + token.raw.length;
      if (token.type === 'codespan' && base + at < end && base + pos > start) return true;
      if ('tokens' in token && token.tokens && visit(token.tokens, token.raw, base + at)) return true;
    }
    return false;
  };
  const slice = text.slice(from, to);
  return visit(Lexer.lexInline(slice), slice, from);
}

export function insertLink(text: string, selection: Selection, pasted?: string): EditorCommand | null {
  const { start, end } = selection;
  if (pasted !== undefined && (start === end || !isSafeExternalUrl(pasted) ||
    touchesFence(text, start, end) || insideInlineCode(text, start, end))) return null;
  const label = linkLabel(text.slice(start, end));
  const url = pasted?.replace(/[()<>]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase()) ?? 'https://';
  const replacement = '[' + label + '](' + url + ')';
  if (pasted !== undefined) return splice(text, start, end, replacement, 'insertFromPaste');
  const address = start + label.length + 3;
  return splice(text, start, end, replacement, 'insertLink', address, address + url.length);
}

interface EditingActions {
  readonly text: string;
  readonly mode: EditMode;
  readonly composing: boolean;
  readonly appendBreak: boolean;
  readonly afterPaste: boolean;
  readonly prefix: string;
  readonly suffix: string;
  selection: Selection;
  getSelection(): Selection;
  edit(start: number, end: number): void;
  render(): void;
  renderPaste(): void;
  resumeAt(selection: Selection): void;
  activateLeaf(leaf: HTMLElement, caret: number): void;
  applyCommand(command: EditorCommand, inputType: string, keyboard?: boolean, defaultReparse?: boolean, before?: Selection): boolean;
  applyFieldEdit(selection: Selection, replacement: string, inputType: string): boolean;
  replaceRenderedSelection(selection: Selection, replacement: string, inputType: string, before?: Selection, finish?: 'resume' | 'paste' | 'caret'): void;
}

function formatShortcut(e: KeyboardEvent, text: string, selection: Selection) {
  if ((!e.ctrlKey && !e.metaKey) || e.altKey) return null;
  const key = e.key.toLowerCase();
  if (!e.shiftKey && key === 'k') return insertLink(text, selection);
  const shortcuts: Partial<Record<string, InlineFormat>> = { b: '**', i: '*', e: '`' };
  const marker = e.shiftKey ? (key === 'x' || key === 's' ? '~~' : undefined) : shortcuts[key];
  return marker ? toggleFormat(text, selection, marker) : null;
}

function lineShortcut(e: KeyboardEvent): LineAction | undefined {
  if (e.altKey && !e.ctrlKey && !e.metaKey) {
    if (e.key === 'ArrowDown') return e.shiftKey ? 'duplicate' : 'down';
    if (e.key === 'ArrowUp' && !e.shiftKey) return 'up';
  }
  if ((!e.ctrlKey && !e.metaKey) || e.altKey) return;
  if (e.shiftKey && e.key.toLowerCase() === 'k') return 'delete';
  if (!e.shiftKey && e.key === 'Enter') return 'task';
  if (!e.shiftKey && /^[0-6]$/.test(e.key)) return Number(e.key);
}

export function editingHandlers(editor: EditingActions, tree: RenderTree, bridge: SelectionBridge,
  caretGeometry: CaretGeometry) {
  const { preview, input } = tree;
  function tableKey(e: KeyboardEvent, cell: HTMLTableCellElement) {
    const row = cell.parentElement as HTMLTableRowElement, table = row.closest('table')!;
    const selection = editor.getSelection();
    if (e.altKey && e.key === 'Enter') {
      const padding = tree.cellPadding(input.parentElement!) ?? { before: '', after: '' };
      const at = selection.start + padding.before.length + 4;
      const cmd = splice(editor.text, selection.start, selection.end, padding.before + '<br>' + padding.after,
        'insertReplacementText', at);
      // A virtual short-row cell needs its real separators before input observers run.
      editor.applyCommand(cmd, cmd.inputType, true, !!padding.before);
      return;
    }
    const columns = table.rows[0].cells.length;
    const index = row.rowIndex * columns + cell.cellIndex;
    const next = index + (e.key === 'Enter' ? columns : e.shiftKey ? -1 : 1);
    if (next < 0) return;
    const target = table.rows[Math.floor(next / columns)]?.cells[next % columns];
    if (target) {
      const leaf = tree.leaves(target)[0];
      if (leaf) editor.activateLeaf(leaf, 0);
      return;
    }
    const { text } = editor;
    let point = selection.start;
    if (row.rowIndex === 0) {
      const end = lineEnd(text, point);
      point = end + lineEnding(text, end).length;
    }
    const ordinal = [...preview.querySelectorAll('table')].indexOf(table);
    const rowText = text.slice(lineStart(text, point), lineEnd(text, point));
    // A completely empty unframed row looks like a framed short row. Its
    // delimiter line still records the table's original pipe style.
    let style = point;
    if (/^[ \t>|]*$/.test(rowText)) {
      const first = tree.leaves(table.rows[0])[0];
      const headerEnd = lineEnd(text, tree.ranges.get(first)!.start);
      style = headerEnd + lineEnding(text, headerEnd).length;
    }
    const cmd = insertTableRow(text, point, columns, next % columns, style);
    if (cmd && editor.applyCommand(cmd, cmd.inputType, true, true)) {
      const rows = preview.querySelectorAll('table')[ordinal]?.rows;
      const target = rows?.[rows.length - 1]?.cells[next % columns];
      const leaf = target && tree.leaves(target)[0];
      if (leaf && !leaf.contains(input)) editor.activateLeaf(leaf, 0);
    }
  }

  function fieldKey(e: KeyboardEvent) {
    if (e.isComposing || editor.composing || input.readOnly || input.disabled) return;
    let command: EditorCommand | null = null;
    if (editor.mode === 'local' && input.parentElement?.classList.contains('table-cell-content')) {
      const cell = input.closest<HTMLTableCellElement>('td,th');
      const tableTab = !e.altKey && !e.ctrlKey && !e.metaKey && e.key === 'Tab';
      const tableNextRow = !e.altKey && !e.shiftKey && (e.ctrlKey || e.metaKey) && e.key === 'Enter';
      const tableBreak = e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key === 'Enter';
      if (cell && (tableTab || tableNextRow || tableBreak)) {
        if (tableTab && e.shiftKey && cell.cellIndex === 0 && (cell.parentElement as HTMLTableRowElement).rowIndex === 0) return;
        e.preventDefault();
        tableKey(e, cell);
        return;
      }
    }
    const action = lineShortcut(e);
    if (action !== undefined) {
      command = lineCommand(editor.text, editor.getSelection(), action);
      if (command) {
        e.preventDefault();
        editor.applyCommand(command, command.inputType, true, editor.mode === 'local');
      } else if (action !== 0) e.preventDefault();
      return;
    }
    if (!e.altKey && !e.ctrlKey && !e.metaKey) {
      if (editor.mode === 'local' && (e.key === 'Tab' || e.key === 'Enter')) {
        const code = input.closest<HTMLElement>('pre > code');
        if (code && (e.key === 'Tab' || !e.shiftKey)) {
          e.preventDefault();
          const continuation = tree.fences.get(code)?.continuation ?? editor.prefix.slice(lineStart(editor.prefix, editor.prefix.length));
          command = codeCommand(editor.text, editor.getSelection(), editor.prefix.length, continuation, e.key, e.shiftKey);
          if (command) editor.applyCommand(command, command.inputType, true);
          return;
        }
      }
      if (input.selectionStart !== input.selectionEnd) command = wrapSelection(editor.text, editor.getSelection(), e.key);
      if (!e.shiftKey && editor.mode === 'local' && input.selectionStart === input.selectionEnd) {
        if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && caretGeometry.moveToNeighbor(e.key === 'ArrowDown')) {
          e.preventDefault();
          return;
        }
        if (e.key === 'Backspace' && input.selectionStart === 0 && !input.closest('pre')) {
          command = unwrapPrefix(editor.text, editor.prefix.length);
        }
      }
      if (!e.shiftKey && e.key === 'Enter' && !editor.appendBreak) {
        command = closeFence(editor.text, editor.getSelection());
        if (command) command.reparse = editor.mode === 'local';
        else command = smartEnter(editor.text, editor.getSelection());
      }
      if (e.key === 'Tab' && !editor.appendBreak) command = indentList(editor.text, editor.getSelection(), e.shiftKey);
    } else if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      command = formatShortcut(e, editor.text, editor.getSelection());
    }
    if (command) {
      e.preventDefault();
      const defaultReparse = editor.mode === 'local' && (e.key === 'Backspace' || e.key === 'Tab' ||
        (e.key === 'Enter' && input.selectionEnd < input.value.length));
      editor.applyCommand(command, command.inputType, true, defaultReparse);
      return;
    }
    if (!e.ctrlKey && !e.metaKey && !e.altKey && input.selectionStart === input.selectionEnd) {
      const at = editor.getSelection().start;
      const back = e.key === 'Backspace' && input.selectionStart === 0 && editor.prefix.match(/(?:\r\n|[\r\n])$/)?.[0];
      const forward = e.key === 'Delete' && input.selectionEnd === input.value.length && editor.suffix.match(/^(?:\r\n|[\r\n])/)?.[0];
      if (back || forward) {
        e.preventDefault();
        editor.replaceRenderedSelection({start: back ? at - back.length : at, end: forward ? at + forward.length : at, direction:'none'},
          '', back ? 'deleteContentBackward' : 'deleteContentForward', editor.getSelection());
        return;
      }
    }
    if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); editor.render(); preview.focus({ preventScroll: true }); }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
      e.preventDefault(); editor.edit(0, editor.text.length); input.select();
    }
  }

  // Chromium replaces a textarea selection with an empty string on image-only paste.
  function fieldPaste(e: ClipboardEvent) {
    const pasted = clipboardText(e.clipboardData);
    if (pasted === undefined) { e.preventDefault(); return; }
    if (input.disabled || input.readOnly || editor.composing) return;
    const selection = editor.getSelection();
    const command = insertLink(editor.text, selection, pasted);
    if (command) { e.preventDefault(); editor.applyCommand(command, command.inputType, true); return; }
    const fence = editor.mode === 'local' ? tree.fences.get(input.parentElement!) : undefined;
    if (fence?.continuation && !fence.empty && /[\r\n]/.test(pasted)) {
      e.preventDefault();
      editor.applyFieldEdit(selection, pasted.replace(/\r\n?|\n/g, m => m + fence.continuation), 'insertFromPaste');
      return;
    }
    if (editor.mode === 'local' && input.closest('p,li') && !input.closest('pre,table')) {
      const text = editor.text;
      const from = lineStart(text, selection.start), to = lineEnd(text, selection.start);
      const emptyItem = selection.end <= to && input.closest('li') &&
        /^[ \t]*(?:[-+*]|\d{1,9}[.)])(?:[ \t]+\[[ xX]\])?[ \t]*$/.test(text.slice(from, to));
      const range = emptyItem ? { ...selection, start: from, end: to } : selection;
      const blocks = blockPaste(text, range, pasted);
      if (blocks !== null) {
        e.preventDefault();
        if (emptyItem) editor.replaceRenderedSelection(range, blocks, 'insertFromPaste', selection, 'paste');
        else if (editor.applyFieldEdit(range, blocks, 'insertFromPaste')) editor.renderPaste();
      }
    }
  }

  function previewPaste(e: ClipboardEvent) {
    if (e.target instanceof HTMLInputElement || e.target === input || input.readOnly || input.disabled || editor.composing) return;
    const text = clipboardText(e.clipboardData);
    if (text === undefined) return;
    e.preventDefault();
    const selected = bridge.renderedSelection();
    const selection = bridge.readingSelection(editor.getSelection(), selected);
    const link = insertLink(editor.text, selection, text);
    if (link) {
      editor.applyCommand(link, link.inputType, false, false, selection);
      return;
    }
    editor.replaceRenderedSelection(selection, text, 'insertFromPaste', selection, selected ? 'resume' : 'paste');
  }

  function previewCut(e: ClipboardEvent) {
    if (e.target instanceof HTMLInputElement || e.target === input || input.disabled || input.readOnly || editor.composing) return;
    const selection = bridge.renderedSelection();
    if (!selection || !e.clipboardData) return;
    e.clipboardData.setData('text/plain', window.getSelection()!.toString());
    e.preventDefault(); editor.replaceRenderedSelection(selection, '', 'deleteByCut');
  }

  function previewKey(e: KeyboardEvent) {
    const target = e.target instanceof Element ? e.target : preview;
    if (target === input || target.closest('button,input') || input.disabled || input.readOnly || editor.composing) return;
    const selection = bridge.renderedSelection();
    const deletion = e.key === 'Backspace' || e.key === 'Delete';
    const altGr = Boolean(e.getModifierState?.('AltGraph')) && !e.metaKey;
    const typing = ((!e.ctrlKey && !e.metaKey && !e.altKey) || altGr) && Array.from(e.key).length === 1;
    const pasteEnter = editor.afterPaste && target === preview && e.key === 'Enter';
    if (selection && selection.start !== selection.end) {
      const command = typing ? wrapSelection(editor.text, selection, e.key) : formatShortcut(e, editor.text, selection);
      if (command) {
        e.preventDefault();
        editor.applyCommand(command, command.inputType, true, true, selection);
        return;
      }
    }
    if (typing || deletion || (e.key === 'Enter' && (selection || pasteEnter))) {
      e.preventDefault();
      const replacement = deletion ? '' : typing ? e.key : '\n';
      const inputType = deletion ? (e.key === 'Backspace' ? 'deleteContentBackward' : 'deleteContentForward')
        : typing ? 'insertText' : 'insertLineBreak';
      if (selection) {
        editor.replaceRenderedSelection(selection, replacement, inputType);
        return;
      }
      const caret = bridge.readingSelection(editor.getSelection(), selection);
      const range = deletion && caret.start === caret.end
        ? { ...caret, ...deletionRange(editor.text, caret.start, e.key === 'Backspace') } : caret;
      if (replacement || range.start !== range.end) {
        editor.replaceRenderedSelection(range, replacement, inputType, caret, 'caret');
      } else editor.resumeAt(caret);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const block = target.closest<HTMLElement>('.markdown-block');
      const leaf = block ? bridge.resolveLeaf(block, target) : tree.containing(editor.selection.start);
      if (leaf) {
        const caret = block ? 0 : editor.selection.start - tree.ranges.get(leaf)!.start;
        editor.activateLeaf(leaf, caret);
      } else if (!block) {
        const caret = editor.selection.start;
        editor.edit(caret, caret);
      }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); editor.edit(0, editor.text.length); input.select(); }
  }

  return { fieldKey, fieldPaste, previewPaste, previewCut, previewKey };
}
