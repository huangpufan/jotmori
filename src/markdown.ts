import { safeMarkedLexer } from './editor/safe-marked';
import { marked, type Token, type Tokens, type Links } from 'marked';
import { deletionRange, inlineRuns, sourceBoundary, sourceMap, visibleBoundary } from './editor/offsets';
import { blankLine, blockSelectors, consumeRawBlock, containerOffsets, markChildBlock, markInlineLines, markQuote } from './editor/quote';
import { icon } from './icons';
import { clipboardText, isMarkdown, openHTMLContext, sanitizedHTML } from './editor/html';
import type { EditMode, Mark, RenderBlock, SourceRange } from './editor/types';
import type { EditorState, Selection } from './history';
import { blockPaste, indentList, insertLink, smartEnter, toggleFormat, unwrapPrefix, type EditorCommand, type InlineFormat } from './editor/ergonomics';
import { FindReplaceController, type FindMatch, type FindOptions } from './editor/find-replace';
import { FindHighlights } from './editor/find-highlights';
import { isSafeExternalUrl } from './editor/links';
import { taskAtPointer, toggleTask } from './editor/task-toggle';
import './editor/chrome.css';

const MAX_FIND_HIGHLIGHTS = 200;
// Dense queries spend the input frame on the nearest matches.
const TRUNCATED_FIND_HIGHLIGHTS = 32;

export interface MarkdownEditorOptions { onOpenExternalUrl?: (url: string) => void }

/** Source offsets stay in UTF-16, matching persisted selections and undo. */
export class MarkdownEditor {
  private sourceText = '';
  private fieldMap?: ReturnType<typeof sourceMap>;
  // A persisted endpoint can fall between CR and LF, which share a native caret.
  private fieldAffinity?: { start: number; end: number; nativeStart: number; nativeEnd: number };
  private newline = '\n';
  private prefix = '';
  private suffix = '';
  private preview = document.createElement('div');
  private mode: EditMode = 'source';
  private ranges = new WeakMap<HTMLElement, SourceRange>();
  private get editing() { return this.mode !== 'reading'; }
  private changeMode(mode: EditMode) {
    if (this.mode === 'reading' && mode !== 'reading' && this.find.query) this.highlights.show([]);
    delete this.preview.dataset.ctrlHint;
    this.mode = mode;
    this.preview.dataset.mode = mode;
  }
  private composing = false;
  // Clicking the writing area after the last line starts a new line on first input.
  private appendBreak = false;
  private emptyFence = false;
  private afterPaste = false;
  private links: Links = {};
  private renderedLength = 0;
  private selection: Selection = { start: 0, end: 0, direction: 'none' };
  private taskMarkers = new WeakMap<HTMLInputElement, number>();
  private highlights = new FindHighlights(this.preview);
  readonly find = new FindReplaceController(this, (matches, active) => this.paintMatches(matches, active));
  constructor(private input: HTMLTextAreaElement, private options: MarkdownEditorOptions = {}) {
    input.rows = 1; input.wrap = 'soft';
    this.preview.className = 'markdown-document';
    this.preview.tabIndex = 0;
    this.preview.setAttribute('aria-label', 'Markdown 正文，点击段落编辑');
    input.before(this.preview);
    this.preview.append(input);
    let width = 0;
    new ResizeObserver(() => {
      const next = this.preview.clientWidth;
      if (next === width) return;
      width = next; this.fitTables();
      if (this.editing && !input.hidden) this.resize();
    }).observe(this.preview);
    input.addEventListener('input', event => {
      if (this.fieldMap) this.fieldSource();
      if (!this.composing && !(event as InputEvent).isComposing) this.materializeBreak();
      this.resize();
      if (this.find.query && this.editing && !this.composing) this.find.refresh();
    });
    input.addEventListener('compositionstart', () => { this.composing = true; });
    input.addEventListener('compositionend', () => {
      this.composing = false;
      this.materializeBreak();
      if (this.find.query) this.find.refresh();
    });
    input.addEventListener('blur', () => {
      setTimeout(() => {
        // Keep plain notes and the empty-note writing surface immediately editable.
        if (document.activeElement?.closest('.jot-find-bar')) return;
        if (!this.editing || this.preview.contains(document.activeElement) || this.composing || !this.input.value || !isMarkdown(this.text)) return;
        this.render();
      }, 0);
    });
    input.addEventListener('input', event => {
      if (this.applyingCommand || (event as InputEvent).inputType !== 'insertFromPaste' || this.mode !== 'source') return;
      const registry = this.ranges, pasted = this.text;
      queueMicrotask(() => {
        if (registry === this.ranges && this.mode === 'source' && pasted === this.text &&
            !this.composing && !input.disabled && isMarkdown(pasted)) this.renderPaste();
      });
    });
    input.addEventListener('keydown', e => {
      if (e.isComposing || this.composing || input.readOnly || input.disabled) return;
      let command: EditorCommand | null = null;
      if (!e.altKey && !e.ctrlKey && !e.metaKey) {
        if (!e.shiftKey && this.mode === 'local' && input.selectionStart === input.selectionEnd) {
          if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && this.moveToNeighbor(e.key === 'ArrowDown')) {
            e.preventDefault();
            return;
          }
          if (e.key === 'Backspace' && input.selectionStart === 0 && !input.closest('pre')) {
            command = unwrapPrefix(this.text, this.prefix.length);
          }
        }
        if (!e.shiftKey && e.key === 'Enter' && !this.appendBreak) {
          command = smartEnter(this.text, this.getSelection());
        }
        if (e.key === 'Tab' && !this.appendBreak) command = indentList(this.text, this.getSelection(), e.shiftKey);
      } else if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const key = e.key.toLowerCase();
        const shortcuts: Partial<Record<string, InlineFormat>> = { b: '**', i: '*', e: '`' };
        const marker = e.shiftKey ? (key === 'x' || key === 's' ? '~~' : undefined) : shortcuts[key];
        if (marker) command = toggleFormat(this.text, this.getSelection(), marker);
        if (!e.shiftKey && key === 'k') command = insertLink(this.text, this.getSelection());
      }
      if (command) {
        e.preventDefault();
        const reparse = this.mode === 'local' && (e.key === 'Backspace' || e.key === 'Tab' ||
          (e.key === 'Enter' && input.selectionEnd < input.value.length));
        if (this.applyCommand(command, command.inputType, true) && reparse) this.resumeAt(command.selection);
        return;
      }
      if (!e.ctrlKey && !e.metaKey && !e.altKey && input.selectionStart === input.selectionEnd) {
        const at = this.getSelection().start;
        const back = e.key === 'Backspace' && input.selectionStart === 0 && this.prefix.match(/(?:\r\n|[\r\n])$/)?.[0];
        const forward = e.key === 'Delete' && input.selectionEnd === input.value.length && this.suffix.match(/^(?:\r\n|[\r\n])/)?.[0];
        if (back || forward) {
          e.preventDefault();
          this.replaceRenderedSelection({start: back ? at - back.length : at, end: forward ? at + forward.length : at, direction:'none'},
            '', back ? 'deleteContentBackward' : 'deleteContentForward', this.getSelection());
          return;
        }
      }
      if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); this.render(); this.preview.focus({ preventScroll: true }); }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault(); this.edit(0, this.text.length); this.input.select();
      }
    });
    // Chromium replaces a textarea selection with an empty string on image-only paste.
    input.addEventListener('paste', e => {
      const pasted = clipboardText(e.clipboardData);
      if (pasted === undefined) { e.preventDefault(); return; }
      if (input.disabled || input.readOnly || this.composing) return;
      const selection = this.getSelection();
      const command = insertLink(this.text, selection, pasted);
      if (command) { e.preventDefault(); this.applyCommand(command, command.inputType, true); return; }
      if (this.mode === 'local' && input.closest('p,li') && !input.closest('pre,table')) {
        const blocks = blockPaste(this.text, selection, pasted);
        if (blocks !== null) {
          e.preventDefault();
          if (this.applyFieldEdit(selection, blocks, 'insertFromPaste')) this.renderPaste();
        }
      }
    });
    this.preview.addEventListener('paste', e => {
      if (e.target === input || input.readOnly || input.disabled || this.composing) return;
      const text = clipboardText(e.clipboardData);
      if (text === undefined) return;
      e.preventDefault();
      const selected = this.renderedSelection();
      const selection = selected ?? this.getSelection();
      const link = insertLink(this.text, selection, text);
      if (link) {
        if (this.editing && selected) {
          this.edit(0, this.text.length);
          this.selectField(selected.start, selected.end, selected.direction);
        } else this.selection = selection;
        this.applyCommand(link, link.inputType);
        return;
      }
      if (selected) { this.replaceRenderedSelection(selected, text, 'insertFromPaste'); return; }
      this.edit(0, this.text.length);
      this.selectField(selection.start, selection.end, selection.direction);
      if (this.applyFieldEdit(selection, text, 'insertFromPaste')) this.renderPaste();
    });
    this.preview.addEventListener('dragstart', e => e.preventDefault());
    let selectedPress: { x: number; y: number } | undefined;
    this.preview.addEventListener('pointerdown', e => {
      this.afterPaste = false;
      selectedPress = window.getSelection()?.toString() ? { x: e.clientX, y: e.clientY } : undefined;
      this.trackSelectionDrag(e);
    });
    this.preview.addEventListener('pointerover', e => {
      const anchor = e.target instanceof Element && e.target.closest('a');
      if (this.mode === 'reading' && anchor && isSafeExternalUrl(anchor.getAttribute('href') ?? '')) {
        this.preview.dataset.ctrlHint = 'Ctrl / ⌘ + 点击打开链接';
      }
    });
    this.preview.addEventListener('pointerout', () => { delete this.preview.dataset.ctrlHint; });
    this.preview.addEventListener('pointercancel', () => { selectedPress = undefined; });
    this.preview.addEventListener('click', e => {
      const samePoint = selectedPress && Math.hypot(e.clientX - selectedPress.x, e.clientY - selectedPress.y) < 3;
      selectedPress = undefined;
      const target = e.target instanceof Element ? e.target : null;
      const anchor = target?.closest('a');
      if (anchor && (e.ctrlKey || e.metaKey) && this.mode === 'reading') {
        e.preventDefault(); e.stopPropagation();
        const url = isSafeExternalUrl(anchor.getAttribute('href') ?? '');
        if (url && !this.input.disabled && !this.composing) this.options.onOpenExternalUrl?.(url);
        return;
      }
      if (this.input.disabled || this.input.readOnly || this.composing || e.target === input) return;
      const marker = this.mode === 'reading' ? taskAtPointer(e, this.taskMarkers) : undefined;
      if (marker !== undefined) {
        e.preventDefault(); e.stopPropagation();
        const next = toggleTask(this.text, marker, this.getSelection());
        if (next) this.applyCommand(next, 'insertReplacementText');
        this.preview.focus({ preventScroll: true });
        return;
      }
      const selected = window.getSelection();
      if (selected && !selected.isCollapsed) {
        // Chromium can leave the old range selected on a stationary click inside it.
        if (!samePoint || e.detail !== 1 || e.shiftKey) return;
        selected.removeAllRanges();
      }
      if (!target || target.closest('button')) return;
      let block = target.closest<HTMLElement>('.markdown-block');
      if (target === this.preview) {
        const bounds = this.preview.getBoundingClientRect();
        if (e.clientX >= bounds.left + this.preview.clientWidth) return;
        // The document's padding and the empty paper below a short note are
        // outside its blocks. Resolve the row at the pointer's height.
        const row = [...this.preview.children].find(el =>
          !el.hasAttribute('hidden') && el.getBoundingClientRect().bottom > e.clientY);
        if (row === input || this.mode === 'source') {
          input.focus({preventScroll:true});
          const at = this.clickedOffset(input, input.value, e);
          input.setSelectionRange(at, at);
          return;
        }
        if (!row || row.classList.contains('markdown-append')) { this.appendAtEnd(); return; }
        block = row as HTMLElement;
      }
      const leaf = block && this.resolveLeaf(block, target, e.clientX, e.clientY);
      if (!leaf) {
        if (this.editing) input.focus({preventScroll:true});
        return;
      }
      e.preventDefault();
      const range = this.ranges.get(leaf)!;
      this.activateLeaf(leaf, this.clickedOffset(leaf, range.source, e));
      this.revealClickedCaret(e.clientY);
    });
    this.preview.addEventListener('cut', e => {
      if (e.target === input || input.disabled || input.readOnly || this.composing) return;
      const selection = this.renderedSelection();
      if (!selection || !e.clipboardData) return;
      e.clipboardData.setData('text/plain', window.getSelection()!.toString());
      e.preventDefault(); this.replaceRenderedSelection(selection, '', 'deleteByCut');
    });
    this.preview.addEventListener('keydown', e => {
      const target = e.target instanceof Element ? e.target : this.preview;
      if (target === input || target.closest('button') || input.disabled || input.readOnly || this.composing) return;
      const selection = this.renderedSelection();
      const deletion = e.key === 'Backspace' || e.key === 'Delete';
      const typing = !e.ctrlKey && !e.metaKey && !e.altKey && Array.from(e.key).length === 1;
      const ime = e.isComposing || e.key === 'Process';
      const pasteEnter = this.afterPaste && target === this.preview && e.key === 'Enter';
      if (ime) {
        if (!selection) this.resumeAt(this.keyboardSelection(target));
        return;
      }
      if (typing || deletion || (e.key === 'Enter' && (selection || pasteEnter))) {
        e.preventDefault();
        const replacement = deletion ? '' : typing ? e.key : '\n';
        const inputType = deletion ? (e.key === 'Backspace' ? 'deleteContentBackward' : 'deleteContentForward')
          : typing ? 'insertText' : 'insertLineBreak';
        if (selection) {
          this.replaceRenderedSelection(selection, replacement, inputType);
          return;
        }
        const caret = this.keyboardSelection(target);
        this.resumeAt(caret);
        const range = deletion && caret.start === caret.end
          ? { ...caret, ...deletionRange(this.text, caret.start, e.key === 'Backspace') } : caret;
        if (range.start < this.prefix.length || range.end > this.text.length - this.suffix.length) {
          this.replaceRenderedSelection(range, replacement, inputType, caret);
        } else if (replacement || range.start !== range.end) {
          this.applyFieldEdit(range, replacement, inputType);
        }
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        const block = target.closest<HTMLElement>('.markdown-block');
        const leaf = block ? this.resolveLeaf(block, target) : this.leaves(this.preview).find(el => {
          const range = this.ranges.get(el)!; return range.start <= this.selection.start && range.end >= this.selection.start;
        });
        if (leaf) {
          const caret = block ? 0 : this.selection.start - this.ranges.get(leaf)!.start;
          this.activateLeaf(leaf, caret);
        } else if (!block) {
          const caret = this.selection.start;
          this.edit(caret, caret);
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); this.edit(0, this.text.length); this.input.select(); }
    }, true);
  }
  private keyboardSelection(target: Element): Selection {
    const selection = this.getSelection();
    const block = target.closest<HTMLElement>('.markdown-block');
    if (block) {
      const leaf = this.resolveLeaf(block, target);
      const range = leaf && this.ranges.get(leaf);
      const start = range && leaf ? range.start + this.leafShift(leaf, range.start) : Number(block.dataset.start);
      if (Number.isFinite(start) && (!range || selection.start < start || selection.end > start + range.source.length)) {
        return { start, end: start, direction: 'none' };
      }
    }
    const length = this.text.length;
    const start = Math.min(length, Math.max(0, selection.start));
    const end = Math.min(length, Math.max(start, selection.end));
    return { start, end, direction: selection.direction };
  }
  private materializeBreak() {
    if (!this.input.value) return;
    if (this.appendBreak) {
      this.prefix += this.newline;
      this.appendBreak = false;
    }
    if (this.emptyFence) {
      this.suffix = this.newline + this.suffix;
      this.emptyFence = false;
    }
  }
  private renderPaste() {
    this.render();
    this.afterPaste = true;
  }
  private setField(raw: string, documentText: string, start = 0) {
    this.fieldMap = undefined;
    this.fieldAffinity = undefined;
    this.newline = '\n';
    if (documentText.includes('\r')) {
      // For a one-line leaf inherit its enclosing line's ending (the previous
      // ending at EOF). Untouched mixed endings keep their individual spelling.
      this.newline = raw.match(/\r\n|[\r\n]/)?.[0] ??
        documentText.slice(start).match(/\r\n|[\r\n]/)?.[0] ??
        documentText.slice(0, start).match(/(?:\r\n|[\r\n])(?=[^\r\n]*$)/)?.[0] ?? '\n';
      this.fieldMap = sourceMap(raw);
    }
    this.input.value = this.fieldMap?.value ?? raw;
  }
  private fieldSource() {
    const value = this.input.value, previous = this.fieldMap;
    if (!previous) return value;
    if (value === previous.value) return previous.raw;
    // Anchor the unchanged suffix at the post-input caret. This distinguishes
    // adjacent blank lines with different endings on Backspace and Delete.
    let oldEnd = previous.value.length, end = value.length;
    while (end > this.input.selectionEnd && oldEnd && previous.value[oldEnd - 1] === value[end - 1]) { oldEnd--; end--; }
    let start = 0;
    while (start < end && start < oldEnd && previous.value[start] === value[start]) start++;
    while (start < end && start < oldEnd && previous.value[oldEnd - 1] === value[end - 1]) { oldEnd--; end--; }
    const inserted = value.slice(start, end);
    const newline = inserted.includes('\n') ? previous.raw.slice(previous.offsets[start]).match(/\r\n|[\r\n]/)?.[0] ?? this.newline : this.newline;
    const insertedRaw = inserted.replaceAll('\n', newline);
    const rawStart = previous.offsets[start], rawEnd = previous.offsets[oldEnd];
    const raw = previous.raw.slice(0, rawStart) + insertedRaw + previous.raw.slice(rawEnd);
    this.fieldAffinity = undefined;
    this.fieldMap = sourceMap(raw);
    if (this.fieldMap.value !== value) {
      // Removing text between a lone CR and a lone LF can form a new CRLF.
      // Reproject the native selection through the splice before collapsing it.
      const boundary = (at: number) => {
        if (at <= start) return previous.offsets[at];
        if (at >= end) return rawStart + insertedRaw.length + previous.offsets[oldEnd + at - end] - rawEnd;
        return rawStart + sourceMap(insertedRaw).offsets[at - start];
      };
      const { selectionStart, selectionEnd, selectionDirection } = this.input;
      this.input.value = this.fieldMap.value;
      this.selectField(boundary(selectionStart), boundary(selectionEnd), selectionDirection);
    }
    return raw;
  }
  private fieldOffset(rawOffset: number) {
    if (!this.fieldMap) return Math.max(0, rawOffset);
    this.fieldSource();
    const { offsets } = this.fieldMap;
    let low = 0, high = offsets.length - 1;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (offsets[mid] < rawOffset) low = mid + 1;
      else high = mid;
    }
    return low;
  }
  private selectField(start: number, end: number, direction?: Selection['direction']) {
    const nativeStart = this.fieldOffset(start), nativeEnd = this.fieldOffset(end);
    this.input.setSelectionRange(nativeStart, nativeEnd, direction);
    const map = this.fieldMap;
    this.fieldAffinity = map && start >= 0 && end <= map.raw.length &&
      (map.offsets[nativeStart] !== start || map.offsets[nativeEnd] !== end)
      ? { start, end, nativeStart, nativeEnd } : undefined;
  }
  get text() { return this.editing ? this.prefix + this.fieldSource() + this.suffix : this.sourceText; }
  get currentMode(): EditMode { return this.mode; }
  toggleSourceMode() {
    if (this.mode === 'source') {
      if (this.text) this.render();
    } else {
      const sel = this.getSelection();
      this.edit(0, this.text.length, sel.start);
      this.selectField(sel.start, sel.end, sel.direction);
    }
  }
  getSelection(): Selection {
    if (!this.editing) return this.selection;
    if (this.fieldMap) this.fieldSource();
    const offsets = this.fieldMap?.offsets;
    const { selectionStart, selectionEnd, selectionDirection } = this.input;
    const affinity = this.fieldAffinity;
    if (affinity && affinity.nativeStart === selectionStart && affinity.nativeEnd === selectionEnd) {
      return { start: this.prefix.length + affinity.start, end: this.prefix.length + affinity.end, direction: selectionDirection };
    }
    this.fieldAffinity = undefined;
    return { start: this.prefix.length + (offsets?.[selectionStart] ?? selectionStart),
      end: this.prefix.length + (offsets?.[selectionEnd] ?? selectionEnd), direction: selectionDirection };
  }
  set(text: string, selection: Selection) {
    this.appendBreak = false; this.emptyFence = false; this.afterPaste = false;
    this.prefix = ''; this.suffix = ''; this.sourceText = text; this.selection = selection; this.changeMode('reading');
    for (const property of ['font-size', 'font-weight', 'line-height', 'font-family', 'min-height']) this.input.style.removeProperty(property);
    const tokens = text ? safeMarkedLexer(text) : null;
    if (text && isMarkdown(text, tokens)) this.render(tokens);
    else {
      this.showSource(text, selection);
      if (this.find.query) this.find.refresh();
    }
  }
  focus(selection: Selection) {
    if (!this.editing) { this.preview.focus({ preventScroll: true }); return; }
    this.input.focus({ preventScroll: true });
    this.selectField(selection.start - this.prefix.length, selection.end - this.prefix.length, selection.direction);
    this.resize();
  }
  private resize() {
    if (CSS.supports('field-sizing', 'content')) return;
    // Older WebViews briefly collapse the field while measuring scrollHeight.
    const scrollTop = this.preview.scrollTop;
    this.input.style.height = 'auto';
    const line = parseFloat(getComputedStyle(this.input).lineHeight) || 30;
    this.input.style.height = `${Math.max(1, Math.round(this.input.scrollHeight / line)) * line}px`;
    this.input.scrollTop = 0;
    this.preview.scrollTop = scrollTop;
  }
  private edit(start: number, end: number, caret = 0, target?: HTMLElement, takeFocus = true) {
    const scrollTop = this.preview.scrollTop;
    const text = this.text;
    const local = !!target;
    const sameRange = (el: HTMLElement, from: number, to: number) => {
      const range = this.ranges.get(el)!;
      return range.start === from && range.end === to;
    };
    let ordinal = 0;
    if (this.editing) {
      if (target) {
        const range = this.ranges.get(target)!;
        ordinal = this.leaves(this.preview).filter(el => sameRange(el, range.start, range.end)).indexOf(target);
      }
      this.render();
    }
    this.appendBreak = false;
    let block: HTMLElement | undefined;
    if (local) {
      // Writing in a separator can merge its neighbors into one paragraph.
      // Carry the absolute caret into the newly parsed leaf on the next click.
      const at = start + caret;
      const leaves = this.leaves(this.preview);
      if (this.ranges.has(target)) block = target;
      else {
        const exact = leaves.filter(el => sameRange(el, start, end));
        block = exact[ordinal] ?? exact.find(el => el.tagName === target.tagName) ?? exact[0];
      }
      block ??= leaves.find(el => {
        const range = this.ranges.get(el)!;
        return range.start <= at && at <= range.end;
      });
      if (block) {
        ({start, end} = this.ranges.get(block)!);
        caret = at - start;
      }
    } else {
      block = [...this.preview.children].find(el => Number((el as HTMLElement).dataset.start) === start) as HTMLElement | undefined;
    }
    this.input.style.fontSize = ''; this.input.style.fontWeight = ''; this.input.style.lineHeight = ''; this.input.style.fontFamily = ''; this.input.style.minHeight = '';
    if (local && block) {
      const style = getComputedStyle(block);
      this.input.style.fontSize = style.fontSize; this.input.style.fontWeight = style.fontWeight;
      this.input.style.lineHeight = style.lineHeight; this.input.style.fontFamily = style.fontFamily;
    }
    this.prefix = text.slice(0, start); this.suffix = text.slice(end); this.setField(text.slice(start, end), text, start);
    this.emptyFence = block?.tagName === 'CODE' && start === end && /^ {0,3}(?:`{3,}|~{3,})[ \t]*(?:\r\n|[\r\n]|$)/.test(this.suffix);
    this.changeMode(local ? 'local' : start === 0 && end === text.length ? 'source' : 'insertion'); this.input.hidden = false;
    if (local && block) block.replaceChildren(this.input);
    else if (block) block.replaceWith(this.input);
    else {
      const next = [...this.preview.querySelectorAll<HTMLElement>('.markdown-block')].find(el => Number(el.dataset.start) > start);
      this.preview.insertBefore(this.input, next || this.preview.lastChild);
    }
    if (!local) this.preview.querySelectorAll<HTMLElement>('.markdown-block').forEach(el => { const offset = Number(el.dataset.start); if (offset >= start && offset < end) el.remove(); });
    if (takeFocus) this.input.focus({ preventScroll: true });
    this.selectField(caret, caret);
    this.resize();
    this.preview.scrollTop = scrollTop;
    this.input.dispatchEvent(new Event('select'));
  }
  private leaves(container: HTMLElement) {
    return [...container.querySelectorAll<HTMLElement>('.markdown-leaf')].filter(el => this.ranges.has(el));
  }
  private activateLeaf(leaf: HTMLElement, caret: number, takeFocus = true) {
    if (leaf.contains(this.input)) {
      if (takeFocus) this.input.focus({ preventScroll: true });
      this.input.setSelectionRange(caret, caret);
      this.input.dispatchEvent(new Event('select'));
      return;
    }
    const range = this.ranges.get(leaf)!;
    // Rendered neighbors still refer to the source before the active leaf changed.
    const shift = this.leafShift(leaf, range.start);
    this.edit(range.start + shift, range.end + shift, caret, leaf, takeFocus);
  }
  private leafShift(leaf: HTMLElement, start: number) {
    if (!this.editing) return 0;
    const after = !!(this.input.compareDocumentPosition(leaf) & Node.DOCUMENT_POSITION_FOLLOWING);
    return start > this.prefix.length || start === this.prefix.length && after ? this.text.length - this.renderedLength : 0;
  }
  private moveToNeighbor(down: boolean) {
    const { value, selectionStart: caret } = this.input;
    const edge = down ? value.length : 0;
    if (caret !== edge) {
      if ((down ? value.slice(caret) : value.slice(0, caret)).includes('\n')) return false;
      const [current, boundary] = this.fieldCaretRows([caret, edge]);
      if (Math.abs(current - boundary) > 1) return false;
    }
    const leaves = this.leaves(this.preview);
    const current = leaves.indexOf(this.input.parentElement!);
    if (current < 0) return false;
    for (let i = current + (down ? 1 : -1); i >= 0 && i < leaves.length; i += down ? 1 : -1) {
      const leaf = leaves[i];
      if (leaf.classList.contains('markdown-blank-line')) continue;
      this.activateLeaf(leaf, Math.min(caret, this.ranges.get(leaf)!.source.length));
      this.revealClickedCaret(down ? this.preview.getBoundingClientRect().bottom : this.preview.getBoundingClientRect().top);
      this.input.scrollIntoView({ block: 'nearest' });
      return true;
    }
    return false;
  }
  private fieldCaretRows(offsets: number[]) {
    const field = this.input.getBoundingClientRect();
    const mirror = document.createElement('div');
    const style = getComputedStyle(this.input);
    for (const property of ['font', 'line-height', 'letter-spacing', 'white-space', 'overflow-wrap',
      'word-break', 'text-indent', 'tab-size', 'padding', 'border', 'box-sizing', 'direction']) {
      mirror.style.setProperty(property, style.getPropertyValue(property));
    }
    Object.assign(mirror.style, { position:'fixed', visibility:'hidden', pointerEvents:'none', top:'0', left:'0', width:field.width+'px' });
    const text = document.createTextNode(this.input.value + '\u200b');
    mirror.append(text);
    document.body.append(mirror);
    const origin = field.top - mirror.getBoundingClientRect().top - this.input.scrollTop;
    const range = document.createRange();
    const rows = offsets.map(offset => {
      range.setStart(text, offset);
      range.collapse(true);
      const rect = range.getBoundingClientRect();
      return origin + rect.top + rect.height / 2;
    });
    mirror.remove();
    return rows;
  }
  private revealClickedCaret(pointerY: number) {
    const viewport = this.preview.getBoundingClientRect();
    const field = this.input.getBoundingClientRect();
    if (field.top >= viewport.top && field.bottom <= viewport.bottom) return;
    const [y] = this.fieldCaretRows([this.input.selectionStart]);
    if (y < viewport.top || y > viewport.bottom) {
      this.preview.scrollTop += y - Math.max(viewport.top + 2, Math.min(pointerY, viewport.bottom - 2));
    }
  }
  private trackSelectionDrag(down: PointerEvent) {
    const target = down.target;
    // Chromium treats a drag starting on a link as a URL drag even in reading mode.
    const fromLink = target instanceof Element && target.closest('a');
    if ((this.mode !== 'local' && !(this.mode === 'reading' && fromLink)) || down.button !== 0 || !down.isPrimary || down.pointerType === 'touch' || down.shiftKey ||
        this.composing || this.input.readOnly || this.input.disabled || !(target instanceof Element) || target.closest('button')) return;
    const fromInput = target === this.input;
    let source: number | undefined;
    if (!fromInput) {
      const leaf = target.closest<HTMLElement>('.markdown-leaf');
      if (!leaf || !this.ranges.has(leaf)) return;
      const range = this.ranges.get(leaf)!;
      const shift = this.leafShift(leaf, range.start);
      source = range.start + shift + this.clickedOffset(leaf, range.source, down);
    }

    // A textarea selection cannot cross into another DOM node. Leave native
    // single-field scrolling/selection alone until the gesture needs both.
    let registry = this.ranges;
    let anchor: ReturnType<MarkdownEditor['renderedPoint']>;
    let x = down.clientX, y = down.clientY, frame = 0;
    const update = () => {
      const rect = this.preview.getBoundingClientRect();
      const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));
      const end = document.caretRangeFromPoint(clamp(x, rect.left + 2, rect.right - 2), clamp(y, rect.top + 2, rect.bottom - 2));
      if (anchor && end && this.preview.contains(end.startContainer)) {
        window.getSelection()?.setBaseAndExtent(anchor.node, anchor.offset, end.startContainer, end.startOffset);
      }
    };
    const scroll = () => {
      frame = 0;
      if (!anchor?.node.isConnected || registry !== this.ranges) { finish(); return; }
      const rect = this.preview.getBoundingClientRect();
      const distance = y < rect.top + 16 ? y - rect.top - 16 : Math.max(0, y - rect.bottom + 16);
      const before = this.preview.scrollTop;
      this.preview.scrollTop += Math.max(-24, Math.min(24, distance));
      update();
      if (this.preview.scrollTop !== before) frame = requestAnimationFrame(scroll);
    };
    const move = (event: PointerEvent) => {
      if (event.pointerId !== down.pointerId) return;
      if (!event.buttons || registry !== this.ranges || this.input.readOnly || this.composing) { finish(); return; }
      x = event.clientX; y = event.clientY;
      // Read after the browser placed the initial caret, before its first drag update.
      source ??= this.getSelection().start;
      if (!anchor) {
        if (Math.hypot(x - down.clientX, y - down.clientY) < 4) return;
        if (fromInput && document.elementFromPoint(x, y) === this.input) return;
        this.preview.setPointerCapture(down.pointerId);
        if (this.editing) this.render();
        registry = this.ranges;
        anchor = this.renderedPoint(source);
        if (!anchor) { finish(); return; }
        this.preview.focus({ preventScroll: true });
      }
      event.preventDefault();
      update();
      if (!frame) frame = requestAnimationFrame(scroll);
    };
    const finish = () => {
      if (this.preview.hasPointerCapture(down.pointerId)) this.preview.releasePointerCapture(down.pointerId);
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', finish, true);
      window.removeEventListener('blur', finish);
      window.removeEventListener('pointercancel', finish);
      cancelAnimationFrame(frame);
    };
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', finish, true);
    window.addEventListener('blur', finish);
    window.addEventListener('pointercancel', finish);
  }
  private resolveLeaf(block: HTMLElement, target: Element, x?: number, y?: number) {
    for (let el: Element | null = target; el && block.contains(el); el = el.parentElement) {
      if (el instanceof HTMLElement && this.ranges.has(el)) return el;
      if (el === block) break;
    }
    const semantic = target.closest<HTMLElement>('li,td,th,pre,blockquote');
    const scope = semantic && block.contains(semantic) ? semantic : block;
    const candidates = this.leaves(scope);
    if (x === undefined || y === undefined) return candidates[0];
    let nearest: HTMLElement | undefined, distance = Infinity;
    for (const el of candidates) {
      const rect = el.getBoundingClientRect();
      const dx = Math.max(rect.left - x, 0, x - rect.right);
      const dy = Math.max(rect.top - y, 0, y - rect.bottom);
      const next = dx * dx + dy * dy;
      if (next < distance) { distance = next; nearest = el; }
    }
    return nearest;
  }
  private addCodeCopy(code: HTMLElement, text: string, continuationIndent = 0) {
    const pre = code.parentElement!;
    const language = [...code.classList].find(c => c.startsWith('language-'))?.slice(9);
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'code-copy icon-button';
    if (language) button.dataset.lang = language;
    const feedback = (label: string, glyph: string, copied = false) => {
      button.setAttribute('aria-label', label); button.title = label;
      button.innerHTML = icon(glyph); button.classList.toggle('copied', copied);
    };
    feedback('复制代码', 'copy');
    let timer: ReturnType<typeof setTimeout>;
    button.onclick = async event => {
      event.stopPropagation();
      clearTimeout(timer); button.disabled = true;
      const value = code.contains(this.input) ? this.input.value.split('\n').map((line, index) => index ? line.replace(new RegExp(`^[ \t]{0,${continuationIndent}}`), '') : line).join('\n') : text;
      try {
        await navigator.clipboard.writeText(value);
        feedback('已复制代码', 'check', true);
        timer = setTimeout(() => feedback('复制代码', 'copy'), 1500);
      } catch { feedback('复制失败，点击重试', 'copy'); }
      finally { button.disabled = false; }
    };
    pre.append(button);
  }
  private mark(element: HTMLElement, start: number, end: number, source: string) {
    if (element instanceof HTMLInputElement) { this.taskMarkers.set(element, start); return; }
    this.ranges.set(element, { start, end, source });
    element.dataset.editStart = String(start);
    element.dataset.editEnd = String(end);
    element.dataset.source = source;
    element.classList.add('markdown-leaf'); element.tabIndex = 0;
    if (!/^H[1-6]$/.test(element.tagName)) element.setAttribute('aria-label', '编辑此段');
  }
  private itemBlocks(owner: HTMLElement, task: boolean) {
    const blocks: HTMLElement[] = [];
    const checkbox = task ? owner.querySelector(':scope > input, :scope > p:first-child > input:first-child') : null;
    let separator = checkbox?.nextSibling;
    if (separator instanceof Text && separator.data.startsWith(' ')) separator.splitText(1);
    else separator = null;
    const collect = (parent: HTMLElement) => {
      let nodes: ChildNode[] = [];
      const flush = () => {
        if (nodes.some(node => node.textContent?.trim() || node instanceof Element)) {
          // Serializer whitespace next to a block is outside the inline text.
          if (nodes[0] instanceof Text && nodes[0].data.startsWith('\n')) nodes[0] = nodes[0].splitText(1);
          const span = document.createElement('span');
          nodes[0].before(span); span.append(...nodes); blocks.push(span);
        }
        nodes = [];
      };
      for (const node of [...parent.childNodes]) {
        if (node === checkbox || node === separator) continue;
        if (node instanceof HTMLElement && /^(P|UL|OL|PRE|BLOCKQUOTE|H[1-6]|TABLE|HR|DIV)$/.test(node.tagName)) {
          flush();
          if (node === checkbox?.parentElement) collect(node); else blocks.push(node);
        } else nodes.push(node);
      }
      flush();
    };
    collect(owner);
    return blocks;
  }
  private prepareLeaves(block: HTMLElement, token: Token, mark: Mark) {
    const { raw, type } = token;
    const markChild = (wrapper: HTMLElement, child: Token, childMark: Mark) =>
      this.prepareLeaves(wrapper, child, childMark);
    if (type === 'list') {
      const list = token as Tokens.List;
      const owners = block.querySelector('ol,ul')?.children;
      if (!owners) return;
      let itemStart = 0;
      for (const [index, item] of list.items.entries()) {
        const owner = owners[index] as HTMLElement;
        const base = itemStart;
        itemStart += item.raw.length;
        const prefix = (line: string, row: number) => {
          if (row) return 0;
          const marker = line.match(/^ *(?:[-+*]|\d+[.)])/)?.[0].length ?? 0;
          return marker + (item.task ? line.slice(marker).match(/^[ \t]*\[[ xX]\]/)?.[0].length ?? 0 : 0);
        };
        if (item.task) {
          const box = owner.querySelector<HTMLInputElement>(':scope > input[type=checkbox], :scope > p:first-child > input[type=checkbox]');
          const marker = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[/.exec(item.raw);
          if (box && marker) mark(box, base + marker[0].length, base + marker[0].length + 1);
        }
        const offsets = containerOffsets(item.raw, item.text, prefix);
        const children = this.itemBlocks(owner, item.task);
        const insertBlanks = (from: number, to: number, before?: HTMLElement) => {
          for (const match of item.raw.slice(from, to).matchAll(/\n([ \t]*)(?=\n)/g)) {
            const blank = blankLine(match[1], base + from + match.index + 1, mark);
            if (before) before.before(blank); else owner.append(blank);
          }
        };
        let cursor = 0, previousEnd = 0;
        for (const child of item.tokens) {
          if (child.type === 'space' || child.type === 'checkbox') continue;
          // Loose tasks put the checkbox token inside the first paragraph.
          const checkbox = 'tokens' in child && child.tokens?.[0];
          const snippet = checkbox && checkbox.type === 'checkbox' ? child.raw.slice(checkbox.raw.length) : child.raw;
          const at = item.text.indexOf(snippet, cursor);
          if (at < 0) continue;
          cursor = at + snippet.length;
          const content = snippet.replace(/\n+$/, '');
          const inline = child.type === 'paragraph' || child.type === 'text';
          const selector = inline ? 'p,span' : blockSelectors[child.type];
          const index = selector ? children.findIndex(el => el.matches(selector)) : -1;
          const target = index >= 0 ? children.splice(0, index + 1)[index] : undefined;
          if (target) insertBlanks(previousEnd, offsets[at], target);
          previousEnd = offsets[at + content.length];
          if (child.type === 'html') consumeRawBlock(children, child.raw);
          if (!target) continue;
          const childMark: Mark = (el, from, to) => mark(el, base + offsets[at + from], base + offsets[at + to]);
          if (inline) {
            let pos = 0;
            const lines = content.split('\n').map(line => {
              const text = line.trimStart();
              const start = pos + line.length - text.length;
              pos += line.length + 1;
              return { start, text };
            });
            markInlineLines(target, lines, childMark, target.tagName === 'SPAN');
          } else {
            markChildBlock(target, child, childMark, markChild);
          }
        }
        insertBlanks(previousEnd, item.raw.length);
        if (!item.tokens.length) {
          const span = document.createElement('span'); owner.prepend(span);
          mark(span, base + offsets[0], base + offsets[0]);
        }
      }
    } else if (type === 'heading') {
      const heading = block.querySelector<HTMLElement>('h1,h2,h3,h4,h5,h6');
      if (heading) {
        const opening = raw.match(/^ {0,3}#{1,6}(?:[ \t]+|(?=\n|$))/);
        const start = opening?.[0].length ?? raw.match(/^ {0,3}/)![0].length;
        const body = opening
          ? raw.slice(start).trimEnd().replace(/(?:^|[ \t]+)#+$/, '')
          : raw.slice(start).replace(/\n {0,3}(?:=+|-+)[ \t]*\n*$/, '').trimEnd();
        if (!opening && /[ \t]\n|\n[ \t]/.test(body)) {
          let pos = start;
          const lines = body.split('\n').map(line => {
            const text = line.trim(), leading = line.slice(0, line.length - line.trimStart().length);
            const start = pos + leading.length;
            pos += line.length + 1;
            return { start, text, leading, trailing: line.slice(leading.length + text.length) };
          });
          markInlineLines(heading, lines, mark);
        } else mark(heading, start, start + body.length);
      }
    } else if (type === 'code') {
      const code = block.querySelector<HTMLElement>('pre code');
      if (code) {
        const fence = raw.match(/^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n|$)/);
        const indent = raw.match(/^(?: {4}| {0,3}\t)/)?.[0].length ?? 0;
        const start = fence?.[0].length ?? indent;
        let end = raw.replace(/\n+$/, '').length;
        if (fence) {
          const closing = new RegExp('\\n {0,3}' + fence[1][0] + '{' + fence[1].length + ',}[ \\t]*\\n*$').exec(raw);
          if (closing) end = closing.index;
        }
        mark(code, start, Math.max(start, end));
        const absolute = this.ranges.get(code)!.start;
        const before = this.sourceText.slice(0, absolute).match(/(?:^|[\r\n])([ \t]*)$/);
        this.addCodeCopy(code, (token as Tokens.Code).text, before?.[1].length ?? indent);
      }
    } else if (type === 'paragraph' || type === 'text') {
      const paragraph = block.querySelector<HTMLElement>('p');
      if (paragraph) mark(paragraph, 0, raw.replace(/\n+$/, '').length);
    } else if (type === 'blockquote') {
      const quote = block.querySelector<HTMLElement>('blockquote');
      if (quote) markQuote(quote, token as Tokens.Blockquote, mark, markChild);
    } else if (type === 'table') {
      const domRows = block.querySelectorAll('tr');
      const rows = raw.split('\n'); let rowOffset = 0; let domRow = 0;
      for (let i = 0; i < rows.length; i++) {
        const line = rows[i];
        if (i === 1) { rowOffset += line.length + 1; continue; }
        const cells = domRows[domRow++]?.querySelectorAll<HTMLElement>('th,td');
        if (cells) {
          // Keep empty columns in the index and only split on unescaped pipes.
          const pieces = [...line.matchAll(/((?:\\.|[^|\\]|\\$)*)(?:\||$)/g)].filter(m => m[0].length);
          if (line.trimStart().startsWith('|')) pieces.shift();
          pieces.slice(0, cells.length).forEach((piece, index) => {
            const cell = piece[1];
            const content = cell.trim();
            const padding = content ? cell.length - cell.trimStart().length : Math.ceil(cell.length / 2);
            const from = rowOffset + piece.index! + padding;
            const leaf = document.createElement('span'); leaf.className = 'table-cell-content';
            leaf.append(...cells[index].childNodes); cells[index].append(leaf);
            mark(leaf, from, from + content.length);
          });
        }
        rowOffset += line.length + 1;
      }
    }
  }
  private renderedSelection(): Selection | undefined {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return;
    const range = selection.getRangeAt(0);
    if (!this.preview.contains(range.startContainer) || !this.preview.contains(range.endContainer)) return;
    if (this.input.contains(range.startContainer) || this.input.contains(range.endContainer)) return;
    const leaves = this.leaves(this.preview).filter(el => !el.contains(this.input) && range.intersectsNode(el));
    if (!leaves.length) return;
    const first = leaves[0], last = leaves[leaves.length - 1];
    const position = (leaf: HTMLElement, node: Node, offset: number, end: boolean) => {
      const range = this.ranges.get(leaf)!;
      const shift = this.leafShift(leaf, range.start);
      if (!leaf.contains(node)) return (end ? range.end : range.start) + shift;
      return range.start + shift + this.sourceOffset(leaf, node, offset);
    };
    const start = position(first, range.startContainer, range.startOffset, false);
    const end = position(last, range.endContainer, range.endOffset, true);
    if (end <= start) return;
    return { start, end, direction: 'none' };
  }
  private replaceField(start: number, end: number, replacement: string) {
    const value = replacement.replace(/\r\n?/g, '\n');
    if (!this.fieldMap) {
      this.input.setRangeText(value, start, end, 'end');
      return;
    }
    // The requested source range can even split a CRLF restored by history.
    const raw = this.fieldSource();
    const newline = raw.slice(start).match(/\r\n|[\r\n]/)?.[0] ?? this.newline;
    const inserted = value.replaceAll('\n', newline);
    const next = raw.slice(0, start) + inserted + raw.slice(end);
    this.setField(next, this.prefix + next + this.suffix, this.prefix.length);
    this.selectField(start + inserted.length, start + inserted.length);
  }
  private applyingCommand = false;

  private showSource(text: string, selection: Selection) {
    const focused = document.activeElement === this.input;
    this.prefix = ''; this.suffix = '';
    this.appendBreak = false; this.emptyFence = false;
    this.changeMode('source');
    if (this.input.parentElement !== this.preview) this.preview.prepend(this.input);
    for (const child of [...this.preview.children]) if (child !== this.input) child.remove();
    for (const property of ['font-size', 'font-weight', 'line-height', 'font-family', 'min-height']) this.input.style.removeProperty(property);
    this.input.hidden = false;
    this.setField(text, text);
    this.selectField(selection.start, selection.end, selection.direction);
    if (focused) this.input.focus({ preventScroll: true });
    this.resize();
  }

  // App owns history and persistence; observers see both the old selection and the
  // final selection through the same textarea events as native typing.
  private applyCommand(next: EditorState, inputType: string, fromKeyboard = false) {
    if (this.composing || this.input.disabled || this.input.readOnly) return false;
    const init = { bubbles: true, inputType };
    if (!this.input.dispatchEvent(new InputEvent('beforeinput', { ...init, cancelable: true }))) return false;
    const { text, selection } = next;
    const left = this.prefix.length, right = text.length - this.suffix.length;
    if (!this.editing) {
      const hadFocus = this.preview.contains(document.activeElement);
      this.sourceText = text; this.selection = selection;
      this.render();
      if (hadFocus && !this.preview.contains(document.activeElement)) this.preview.focus({ preventScroll: true });
    } else if (selection.start >= left && selection.end <= right && text.startsWith(this.prefix) && text.endsWith(this.suffix)) {
      if (!fromKeyboard) { this.appendBreak = false; this.emptyFence = false; }
      this.setField(text.slice(left, right), text, left);
      this.selectField(selection.start - left, selection.end - left, selection.direction);
    } else {
      this.showSource(text, selection);
    }
    this.applyingCommand = true;
    try { this.input.dispatchEvent(new InputEvent('input', init)); }
    finally { this.applyingCommand = false; }
    return true;
  }

  findMatches(query: string, options?: FindOptions) { return this.find.search(query, options); }

  replaceRange(start: number, end: number, replacement: string, inputType = 'insertReplacementText') {
    const text = this.text;
    if (!this.validRange(start, end, text.length)) return false;
    const caret = start + replacement.length;
    return this.applyCommand({ text: text.slice(0, start) + replacement + text.slice(end),
      selection: { start: caret, end: caret, direction: 'none' } }, inputType);
  }

  replaceAllMatches(query: string, replacement: string, options?: FindOptions) {
    return this.find.replaceAllMatches(query, replacement, options);
  }

  private validRange(start: number, end: number, length: number) {
    return Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= end && end <= length;
  }

  revealRange(start: number, end: number, mode: EditMode = this.mode) {
    if (this.composing || !this.validRange(start, end, this.text.length)) return;
    const selection: Selection = { start, end, direction: 'forward' };
    const takeFocus = this.preview.contains(document.activeElement);
    if (mode === 'reading') {
      if (this.editing) this.render();
      this.selection = selection;
      const range = this.highlights.active;
      const match = this.find.matches[this.find.index];
      if (range && match?.start === start && match.end === end) {
        const box = range.getBoundingClientRect(), viewport = this.preview.getBoundingClientRect();
        if (box.top < viewport.top || box.bottom > viewport.bottom) this.preview.scrollTop += box.top - viewport.top - viewport.height / 2;
        return;
      }
      const from = this.renderedPoint(start), to = this.renderedPoint(end);
      if (from && to && (from.node !== to.node || from.offset !== to.offset || start === end)) {
        if (takeFocus) window.getSelection()?.setBaseAndExtent(from.node, from.offset, to.node, to.offset);
        const owner = from.node instanceof Element ? from.node : from.node.parentElement;
        owner?.scrollIntoView({ block: 'nearest' });
        return;
      }
      // A destination, fence or other source-only match has no visible DOM range.
      mode = 'source';
    }
    if (mode === this.mode && start >= this.prefix.length && end <= this.text.length - this.suffix.length) {
      this.selectField(start - this.prefix.length, end - this.prefix.length, selection.direction);
    } else if (mode === 'local' || mode === 'insertion') {
      if (this.editing) this.render();
      this.resumeAt(selection, takeFocus);
    } else this.showSource(this.text, selection);
    this.input.scrollIntoView({ block: 'nearest' });
    this.revealClickedCaret(this.preview.getBoundingClientRect().top + this.preview.clientHeight / 2);
    if (takeFocus) this.input.focus({ preventScroll: true });
    if (this.find.query) this.paintMatches(this.find.matches, this.find.index);
  }

  private paintMatches(matches: FindMatch[], active: number) {
    const ranges = new Map<number, Range>();
    if (this.mode === 'reading' && matches.length) {
      const budget = this.find.truncated ? TRUNCATED_FIND_HIGHLIGHTS : MAX_FIND_HIGHLIGHTS;
      let index = Math.max(0, Math.min(active - budget / 2, matches.length - budget));
      const limit = Math.min(matches.length, index + budget);
      const leaves = this.preview.getElementsByClassName('markdown-leaf');
      for (let n = 0; index < limit; n++) {
        const leaf = leaves.item(n) as HTMLElement | null;
        if (!leaf) break;
        const source = this.ranges.get(leaf);
        if (!source) continue;
        const { start, end } = source;
        if (start >= matches[limit - 1].end) break;
        while (index < limit && matches[index].end <= start) index++;
        if (index >= limit) break;
        if (matches[index].start >= end) continue;
        const runs = this.offsetRuns(leaf);
        const walker = document.createTreeWalker(leaf, NodeFilter.SHOW_TEXT);
        let node = walker.nextNode() as Text | null, base = 0;
        const point = (source: number) => {
          const offset = visibleBoundary(runs, source - start);
          while (node && offset > base + node.length) {
            base += node.length; node = walker.nextNode() as Text | null;
          }
          if (node) return { node, offset: offset - base };
        };
        for (let i = index; i < limit && matches[i].start < end; i++) {
          const a = point(Math.max(start, matches[i].start)), b = point(Math.min(end, matches[i].end));
          if (!a || !b || (a.node === b.node && a.offset === b.offset)) continue;
          // Several rendered leaves may contribute to a single source match.
          let range = ranges.get(i);
          if (!range) {
            range = document.createRange();
            // Start on the leaf instead of comparing each endpoint to the document root.
            range.selectNodeContents(a.node);
            range.setStart(a.node, a.offset);
            ranges.set(i, range);
          }
          range.setEnd(b.node, b.offset);
        }
      }
    }
    this.highlights.show(Array.from(ranges, ([index, range]) => ({ range, active: index === active })));
  }

  private applyFieldEdit(range: Selection, replacement: string, inputType: string) {
    const init = { bubbles: true, inputType, data: replacement || null };
    if (!this.input.dispatchEvent(new InputEvent('beforeinput', { ...init, cancelable: true }))) return false;
    const base = this.prefix.length;
    this.replaceField(range.start - base, range.end - base, replacement);
    this.input.dispatchEvent(new InputEvent('input', init));
    return true;
  }
  private replaceRenderedSelection(selection: Selection, replacement: string, inputType: string, before = selection) {
    window.getSelection()?.removeAllRanges();
    this.edit(0, this.text.length);
    this.selectField(before.start, before.end, before.direction);
    this.input.dispatchEvent(new Event('select'));
    if (!this.applyFieldEdit(selection, replacement, inputType)) return;
    const caret = this.getSelection().end;
    this.render();
    this.resumeAt({ start:caret, end:caret, direction:'none' });
  }
  private resumeAt(selection: Selection, takeFocus = true) {
    if (this.editing) this.render();
    const leaf = this.leaves(this.preview).find(el => {
      const r = this.ranges.get(el)!; return r.start <= selection.start && r.end >= selection.end;
    });
    if (leaf && this.ranges.get(leaf)!.end >= selection.end) {
      this.activateLeaf(leaf, selection.start - this.ranges.get(leaf)!.start, takeFocus);
    } else if (selection.start === selection.end) {
      this.edit(selection.start, selection.end, 0, undefined, takeFocus);
    } else {
      this.edit(0, this.text.length, 0, undefined, takeFocus);
    }
    this.selectField(selection.start - this.prefix.length, selection.end - this.prefix.length, selection.direction);
  }
  restoreHistory(text: string, selection: Selection) {
    const resume = (this.mode === 'local' || this.mode === 'insertion') && document.activeElement === this.input;
    this.set(text, selection);
    if (!resume || this.editing) return;
    if (selection.start !== selection.end) {
      const start = this.renderedPoint(selection.start), end = this.renderedPoint(selection.end);
      if (start && end) {
        this.preview.focus({ preventScroll: true });
        const [anchor, focus] = selection.direction === 'backward' ? [end, start] : [start, end];
        window.getSelection()?.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset);
        const restored = this.renderedSelection();
        if (restored?.start === selection.start && restored.end === selection.end) return;
        window.getSelection()?.removeAllRanges();
      }
    }
    this.resumeAt(selection);
  }
  private offsetRuns(leaf: HTMLElement) {
    const source = this.ranges.get(leaf)!.source;
    const display = leaf.textContent ?? '';
    if (source === display || leaf.tagName === 'CODE' && display === source + '\n') return [{text: source, start: 0, end: source.length}];
    if (leaf.tagName !== 'CODE') {
      const runs = inlineRuns(source, this.links, leaf.classList.contains('table-cell-content'));
      if (runs.map(run => run.text).join('') === display) return runs;
    }
    // Some rendered blocks (e.g. indented code) strip structural whitespace.
    // Align their literal characters without assigning offsets to missing text.
    const map = source.includes('\r') ? sourceMap(source) : undefined;
    const literal = map?.value ?? source;
    let at = 0;
    return Array.from(display).map(text => {
      const match = literal.indexOf(text, at);
      const start = match < 0 ? at : match;
      if (match >= 0) at = start + text.length;
      return { text, start: map?.offsets[start] ?? start, end: map?.offsets[at] ?? at };
    });
  }
  private sourceOffset(leaf: HTMLElement, node: Node, offset: number) {
    const prefix = document.createRange();
    prefix.selectNodeContents(leaf); prefix.setEnd(node, offset);
    return sourceBoundary(this.offsetRuns(leaf), prefix.toString().length, node instanceof Text && offset < node.length);
  }
  private renderedPoint(at: number) {
    const leaf = this.leaves(this.preview).find(el => {
      const r = this.ranges.get(el)!; return at >= r.start && at <= r.end;
    });
    if (!leaf) return;
    let left = visibleBoundary(this.offsetRuns(leaf), at - this.ranges.get(leaf)!.start);
    const walker = document.createTreeWalker(leaf, NodeFilter.SHOW_TEXT);
    let node: Node = leaf, offset = 0;
    while (walker.nextNode()) {
      node = walker.currentNode;
      const length = node.textContent!.length;
      offset = Math.min(left, length);
      if (left <= length) break;
      left -= length;
    }
    return {node, offset};
  }
  private fitTables() {
    for (const table of this.preview.querySelectorAll<HTMLTableElement>('table')) {
      const columns = table.rows[0]?.cells.length || 1;
      table.classList.toggle('markdown-table-wrap', table.clientWidth / columns < 80);
    }
  }
  private clickedOffset(block: HTMLElement, source: string, event: MouseEvent) {
    const field = block === this.input || block.contains(this.input);
    const rect = (field ? this.input : block).getBoundingClientRect();
    if (event.clientY < rect.top) return 0;
    if (event.clientY >= rect.bottom) return field ? this.input.value.length : source.length;
    const x = Math.max(rect.left + 1, Math.min(event.clientX, rect.right - 1));
    if (field) {
      const caret = document.caretPositionFromPoint?.(x, event.clientY);
      if (caret?.offsetNode === this.input) return caret.offset;
      return event.clientX <= rect.left ? 0 : this.input.value.length;
    }
    const caret = document.caretRangeFromPoint(x, event.clientY);
    if (!caret || !block.contains(caret.startContainer)) return source.length;
    return this.sourceOffset(block, caret.startContainer, caret.startOffset);
  }
  // A table can foster-parent Markdown outside the table, and an unclosed
  // RCDATA element consumes subsequent markup as text. Those HTML parser
  // contexts must see the contiguous input. Ordinary flow wrappers remain
  // independent so users can edit the Markdown between raw HTML blocks.
  private renderHTMLContexts(parts: RenderBlock[]) {
    for (let i = 0; i < parts.length; i++) {
      const first = parts[i];
      if (!/<(?:table|title|textarea)(?=[\s>])/i.test(first.html)) continue;
      const context = openHTMLContext(first.html);
      if (!context) continue;
      const close = new RegExp('</' + context + '\\s*>', 'i');
      let last = i, html = first.html;
      while (last + 1 < parts.length) {
        const next = parts[++last].html;
        html += next;
        if (close.test(next) && openHTMLContext(html) !== context) break;
      }
      if (last === i) continue;
      const group = parts.slice(i, last + 1);
      if (context !== 'table') {
        sanitizedHTML(first.block, html);
        // The browser consumed these tokens inside the original text element.
        // Its editable source includes the swallowed markup and line endings.
        for (const p of group.slice(1)) p.block.replaceChildren();
        const owner = first.block.firstElementChild;
        if (owner instanceof HTMLElement && first.token.type === 'paragraph') first.mark(owner, 0, parts[last].end - first.start);
        else this.prepareLeaves(first.block, first.token, first.mark);
      } else if (group.some(p => blockSelectors[p.token.type])) {
        // Tag only parser-emitted opening tags, then bind the actual nodes
        // after the browser has applied its table insertion rules.
        const attr = 'data-md-' + crypto.randomUUID();
        const html = group.map(({ token, html }, n) => blockSelectors[token.type]
          ? html.replace(/^<(\w+)/, '<$1 ' + attr + '="' + n + '"') : html).join('');
        sanitizedHTML(first.block, html);
        const blanks: HTMLElement[] = [];
        for (const [n, part] of group.entries()) {
          if (part.token.type === 'space') blanks.push(...this.leaves(part.block));
          if (n) part.block.replaceChildren();
          const target = first.block.querySelector<HTMLElement>('[' + attr + '="' + n + '"]');
          if (!target) continue;
          target.removeAttribute(attr);
          target.before(...blanks.splice(0));
          markChildBlock(target, part.token, part.mark, (wrapper, token, mark) => this.prepareLeaves(wrapper, token, mark));
        }
        first.block.append(...blanks);
      }
      i = last;
    }
  }
  render(tokens = safeMarkedLexer(this.text)) {
    const scrollTop = this.preview.scrollTop;
    const wasFocused = document.activeElement === this.input;
    const text = this.text;
    this.selection = this.getSelection();
    this.appendBreak = false; this.emptyFence = false; this.afterPaste = false;
    this.prefix = ''; this.suffix = ''; this.sourceText = text;
    this.fieldMap = undefined; this.fieldAffinity = undefined;
    this.changeMode('reading'); this.input.hidden = true; this.input.value = text;
    this.preview.replaceChildren(this.input);
    this.ranges = new WeakMap();
    const map = tokens && text.includes('\r') ? sourceMap(text) : undefined;
    const normalized = map?.value ?? text;
    const original = (at: number) => map?.offsets[at] ?? at;
    let normalizedStart = 0;
    this.renderedLength = text.length;
    this.links = tokens?.links ?? {};
    if (!tokens) {
      const block = document.createElement('div');
      block.className = 'markdown-block';
      const literal = document.createElement('pre');
      literal.textContent = text;
      this.mark(literal, 0, text.length, text);
      block.append(literal);
      this.preview.append(block);
    }
    const mark: Mark = (el, from, to) => {
      const start = original(from), end = original(to);
      this.mark(el, start, end, text.slice(start, end));
    };
    const contexts: RenderBlock[] | undefined = /<(?:table|title|textarea)(?=[\s>])/i.test(normalized) ? [] : undefined;
    for (const token of tokens ?? []) {
      const tokenStart = normalized.indexOf(token.raw, normalizedStart);
      const start = tokenStart < 0 ? normalizedStart : tokenStart;
      normalizedStart = start + token.raw.length;
      // Definitions supply link targets without drawing a row on the paper.
      if (token.type === 'def') continue;
      const block = document.createElement('div');
      block.className = 'markdown-block'; block.dataset.start = String(original(start));
      block.tabIndex = 0; block.setAttribute('aria-label', '编辑此段');
      const html = marked.parser(Object.assign([token], { links: this.links }));
      sanitizedHTML(block, html);
      if (token.type === 'space') {
        const lines = token.raw.split('\n');
        let position = start;
        lines.forEach((line, i) => {
          // At an interior boundary, the first and last fragments belong
          // to the neighboring content lines. Every row between them is real.
          if ((i > 0 || start === 0) && (i < lines.length - 1 || normalizedStart === normalized.length)) {
            block.append(blankLine(line, position, mark));
          }
          position += line.length + 1;
        });
      }
      const tokenMark: Mark = (el, from, to) => mark(el, start + from, start + to);
      this.prepareLeaves(block, token, tokenMark);
      contexts?.push({ block, token, html, mark: tokenMark, start, end: normalizedStart });
      this.preview.append(block);
    }
    if (contexts) this.renderHTMLContexts(contexts);
    // Marked absorbs a single terminating newline into the previous token.
    if (normalized.endsWith('\n') && tokens && tokens.at(-1)?.type !== 'space') {
      const trailingLine = document.createElement('div');
      trailingLine.className = 'markdown-block';
      trailingLine.append(blankLine('', normalized.length, mark));
      this.preview.append(trailingLine);
    }
    const append = document.createElement('button'); append.type = 'button'; append.className = 'markdown-append'; append.setAttribute('aria-label', '在文末输入');
    append.onclick = () => this.appendAtEnd();
    this.preview.append(append);
    this.fitTables();
    this.preview.scrollTop = scrollTop;
    if (this.find.query) this.find.refresh();
    if (wasFocused) this.preview.focus({ preventScroll: true });
  }
  private appendAtEnd() {
    if (this.input.readOnly || this.input.disabled || this.composing) return;
    const text = this.text;
    if (/[\r\n]$/.test(text)) this.resumeAt({ start:text.length, end:text.length, direction:'none' });
    else {
      this.edit(text.length, text.length);
      this.appendBreak = !!text;
    }
  }
}
