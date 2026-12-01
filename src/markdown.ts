import type { Links } from 'marked';
import { safeMarkedLexer } from './editor/safe-marked';
import { isMarkdown } from './editor/html';
import { defaultEditorLabels, type EditMode, type EditorCommand, type SourceRange, type MarkdownEditorLabels } from './editor/types';
import { FieldCodec } from './editor/field-codec';
import { RenderTree } from './editor/render-tree';
import { SelectionBridge } from './editor/selection-bridge';
import { CaretGeometry } from './editor/caret-geometry';
import { paintMatches, revealRange, validRange } from './editor/find-view';
export type { MarkdownEditorLabels, EditorCommand } from './editor/types';
import type { Selection } from './history';
import { editingHandlers } from './editor/ergonomics';
import { FindReplaceController, type FindMatch, type FindOptions } from './editor/find-replace';
import { FindHighlights } from './editor/find-highlights';
import './editor/chrome.css';

export interface MarkdownEditorOptions { onOpenExternalUrl?: (url: string) => void }

/** Source offsets stay in UTF-16, matching persisted selections and undo. */
export class MarkdownEditor {
  private ranges = new WeakMap<HTMLElement, SourceRange>();
  private links: Links = {};
  private sourceText = '';
  private prefix = '';
  private suffix = '';
  private preview = document.createElement('div');
  private mode: EditMode = 'source';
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
  private selection: Selection = { start: 0, end: 0, direction: 'none' };
  private highlights = new FindHighlights(this.preview);
  private labels = { ...defaultEditorLabels };
  private lifetime = new AbortController();
  private observer: ResizeObserver;
  private blurTimers = new Set<ReturnType<typeof setTimeout>>();
  private field: FieldCodec;
  private tree: RenderTree;
  private bridge: SelectionBridge;
  private caret: CaretGeometry;
  readonly find: FindReplaceController = new FindReplaceController(this,
    (matches, active) => this.paintMatches(matches, active));
  constructor(private input: HTMLTextAreaElement, private options: MarkdownEditorOptions = {}) {
    const signal = this.lifetime.signal;
    this.field = new FieldCodec(input);
    const editor = this;
    const actions = {
      get ranges() { return editor.ranges; },
      get links() { return editor.links; },
      get text() { return editor.text; },
      get mode() { return editor.mode; },
      get composing() { return editor.composing; },
      get appendBreak() { return editor.appendBreak; },
      get afterPaste() { return editor.afterPaste; },
      get prefix() { return editor.prefix; },
      get suffix() { return editor.suffix; },
      get selection() { return editor.selection; },
      set selection(value: Selection) { editor.selection = value; },
      getSelection: this.getSelection.bind(this), edit: this.edit.bind(this),
      render: this.render.bind(this), renderPaste: this.renderPaste.bind(this),
      resumeAt: this.resumeAt.bind(this), activateLeaf: this.activateLeaf.bind(this),
      applyCommand: this.applyCommand.bind(this), applyFieldEdit: this.applyFieldEdit.bind(this),
      replaceRenderedSelection: this.replaceRenderedSelection.bind(this),
      appendAtEnd: this.appendAtEnd.bind(this), clearAfterPaste: () => { this.afterPaste = false; },
      leafShift: this.leafShift.bind(this),
    };
    this.tree = new RenderTree(input, this.preview, actions, this.labels, signal);
    this.bridge = new SelectionBridge(this.tree, actions.leafShift);
    this.caret = new CaretGeometry(this.tree, this.bridge, actions, signal);
    input.rows = 1; input.wrap = 'soft';
    this.preview.className = 'markdown-document';
    this.preview.tabIndex = 0;
    this.preview.setAttribute('aria-label', this.labels.markdownBody);
    input.before(this.preview);
    this.preview.append(input);
    let width = 0;
    this.observer = new ResizeObserver(() => {
      const next = this.preview.clientWidth;
      if (next === width) return;
      width = next; this.tree.fitTables();
      if (this.editing && !input.hidden) this.caret.resize();
    });
    this.observer.observe(this.preview);
    input.addEventListener('input', event => {
      this.field.sync();
      if (!this.composing && !(event as InputEvent).isComposing) this.materializeBreak();
      this.caret.resize();
      if (this.find.query && this.editing && !this.composing) this.find.refresh();
    }, { signal });
    input.addEventListener('compositionstart', () => { this.composing = true; }, { signal });
    input.addEventListener('compositionend', () => {
      this.composing = false;
      this.materializeBreak();
      if (this.find.query) this.find.refresh();
    }, { signal });
    input.addEventListener('blur', () => {
      const timer = setTimeout(() => {
        this.blurTimers.delete(timer);
        // Keep plain notes and the empty-note writing surface immediately editable.
        if (document.activeElement?.closest('.jot-find-bar')) return;
        if (!this.editing || this.preview.contains(document.activeElement) || this.composing || !this.input.value || !isMarkdown(this.text)) return;
        this.render();
      }, 0);
      this.blurTimers.add(timer);
    }, { signal });
    input.addEventListener('input', event => {
      if (this.applyingCommand || (event as InputEvent).inputType !== 'insertFromPaste' || this.mode !== 'source') return;
      const registry = this.ranges, pasted = this.text;
      queueMicrotask(() => {
        if (!signal.aborted && registry === this.ranges && this.mode === 'source' && pasted === this.text &&
            !this.composing && !input.disabled && isMarkdown(pasted)) this.renderPaste();
      });
    }, { signal });
    const keys = editingHandlers(actions, this.tree, this.bridge, this.field, this.caret);
    input.addEventListener('keydown', keys.fieldKey, { signal });
    input.addEventListener('paste', keys.fieldPaste, { signal });
    this.preview.addEventListener('paste', keys.previewPaste, { signal });
    this.preview.addEventListener('dragstart', e => e.preventDefault(), { signal });
    const pointer = this.caret.pointerHandlers(actions, this.labels, url => this.options.onOpenExternalUrl?.(url));
    this.preview.addEventListener('pointerdown', pointer.pointerDown, { signal });
    this.preview.addEventListener('pointerover', pointer.pointerOver, { signal });
    this.preview.addEventListener('pointerout', pointer.pointerOut, { signal });
    this.preview.addEventListener('pointercancel', pointer.pointerCancel, { signal });
    this.preview.addEventListener('click', pointer.click, { signal });
    this.preview.addEventListener('cut', keys.previewCut, { signal });
    this.preview.addEventListener('keydown', keys.previewKey, { signal, capture: true });
  }
  private materializeBreak() {
    if (!this.input.value) return;
    if (this.appendBreak) {
      this.prefix += this.field.newline;
      this.appendBreak = false;
    }
    if (this.emptyFence) {
      this.suffix = this.field.newline + this.suffix;
      this.emptyFence = false;
    }
  }
  private renderPaste() {
    this.render();
    this.afterPaste = true;
  }
  get text() { return this.editing ? this.prefix + this.field.fieldSource() + this.suffix : this.sourceText; }
  get currentMode(): EditMode { return this.mode; }
  toggleSourceMode() {
    if (this.mode === 'source') {
      if (this.text) this.render();
    } else {
      const sel = this.getSelection();
      this.edit(0, this.text.length, sel.start);
      this.field.selectField(sel.start, sel.end, sel.direction);
    }
  }
  getSelection(): Selection {
    return this.editing ? this.field.getSelection(this.prefix.length) : this.selection;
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
    this.field.selectField(selection.start - this.prefix.length, selection.end - this.prefix.length, selection.direction);
    this.caret.resize();
  }
  private edit(start: number, end: number, caret = 0, target?: HTMLElement, takeFocus = true) {
    const scrollTop = this.preview.scrollTop;
    const text = this.text;
    const local = !!target;
    let block: HTMLElement | undefined;
    ({ block, start, end, caret } = this.tree.resolveEditBlock(start, end, caret, target,
      this.editing ? () => this.render() : undefined));
    this.appendBreak = false;
    this.tree.styleField(local, block);
    this.prefix = text.slice(0, start); this.suffix = text.slice(end); this.field.setField(text.slice(start, end), text, start);
    this.emptyFence = block?.tagName === 'CODE' && start === end && /^ {0,3}(?:`{3,}|~{3,})[ \t]*(?:\r\n|[\r\n]|$)/.test(this.suffix);
    this.changeMode(local ? 'local' : start === 0 && end === text.length ? 'source' : 'insertion'); this.input.hidden = false;
    this.tree.mountField(start, end, local, block);
    if (takeFocus) this.input.focus({ preventScroll: true });
    this.field.selectField(caret, caret);
    this.caret.resize();
    this.preview.scrollTop = scrollTop;
    this.input.dispatchEvent(new Event('select'));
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
    return start > this.prefix.length || start === this.prefix.length && after ? this.text.length - this.tree.text.length : 0;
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
    this.field.setField(text, text);
    this.field.selectField(selection.start, selection.end, selection.direction);
    if (focused) this.input.focus({ preventScroll: true });
    this.caret.resize();
  }

  // App owns history and persistence; observers see both the old selection and the
  // final selection through the same textarea events as native typing.
  private applyCommand(next: EditorCommand, inputType = next.inputType, fromKeyboard = false, defaultReparse = false) {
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
      this.field.setField(text.slice(left, right), text, left);
      this.field.selectField(selection.start - left, selection.end - left, selection.direction);
    } else {
      this.showSource(text, selection);
    }
    this.applyingCommand = true;
    try { this.input.dispatchEvent(new InputEvent('input', init)); }
    finally { this.applyingCommand = false; }
    if (next.reparse ?? defaultReparse) this.resumeAt(selection);
    return true;
  }

  findMatches(query: string, options?: FindOptions) { return this.find.search(query, options); }

  replaceRange(start: number, end: number, replacement: string, inputType = 'insertReplacementText') {
    const text = this.text;
    if (!validRange(start, end, text.length)) return false;
    const caret = start + replacement.length;
    return this.applyCommand({ inputType, text: text.slice(0, start) + replacement + text.slice(end),
      selection: { start: caret, end: caret, direction: 'none' } });
  }

  replaceAllMatches(query: string, replacement: string, options?: FindOptions) {
    return this.find.replaceAllMatches(query, replacement, options);
  }

  private paintView() {
    return { mode: this.mode, preview: this.preview, ranges: this.ranges, links: this.links,
      find: this.find, highlights: this.highlights };
  }

  private paintMatches(matches: FindMatch[], active: number) {
    paintMatches(this.paintView(), matches, active);
  }

  revealRange(start: number, end: number, mode: EditMode = this.mode) {
    const editor = this;
    revealRange(start, end, mode, {
      ...this.paintView(), bridge: this.bridge, get mode() { return editor.mode; }, get text() { return editor.text; },
      get prefix() { return editor.prefix; }, get suffix() { return editor.suffix; },
      composing: this.composing, input: this.input, field: this.field, caret: this.caret,
      render: () => this.render(), setSelection: selection => { this.selection = selection; },
      resumeAt: (selection, focus) => this.resumeAt(selection, focus),
      showSource: (text, selection) => this.showSource(text, selection),
    });
  }
  private applyFieldEdit(range: Selection, replacement: string, inputType: string) {
    const init = { bubbles: true, inputType, data: replacement || null };
    if (!this.input.dispatchEvent(new InputEvent('beforeinput', { ...init, cancelable: true }))) return false;
    const base = this.prefix.length;
    this.field.replaceField(range.start - base, range.end - base, replacement, this.prefix, this.suffix);
    this.input.dispatchEvent(new InputEvent('input', init));
    return true;
  }
  private replaceRenderedSelection(selection: Selection, replacement: string, inputType: string, before = selection) {
    window.getSelection()?.removeAllRanges();
    this.edit(0, this.text.length);
    this.field.selectField(before.start, before.end, before.direction);
    this.input.dispatchEvent(new Event('select'));
    if (!this.applyFieldEdit(selection, replacement, inputType)) return;
    const caret = this.getSelection().end;
    this.render();
    this.resumeAt({ start:caret, end:caret, direction:'none' });
  }
  private resumeAt(selection: Selection, takeFocus = true) {
    if (this.editing) this.render();
    const leaf = this.tree.leaves(this.preview).find(el => {
      const r = this.ranges.get(el)!; return r.start <= selection.start && r.end >= selection.end;
    });
    if (leaf && this.ranges.get(leaf)!.end >= selection.end) {
      this.activateLeaf(leaf, selection.start - this.ranges.get(leaf)!.start, takeFocus);
    } else if (selection.start === selection.end) {
      this.edit(selection.start, selection.end, 0, undefined, takeFocus);
    } else {
      this.edit(0, this.text.length, 0, undefined, takeFocus);
    }
    this.field.selectField(selection.start - this.prefix.length, selection.end - this.prefix.length, selection.direction);
  }
  restoreHistory(text: string, selection: Selection) {
    const resume = (this.mode === 'local' || this.mode === 'insertion') && document.activeElement === this.input;
    this.set(text, selection);
    if (!resume || this.editing) return;
    if (this.bridge.restoreSelection(selection)) return;
    this.resumeAt(selection);
  }
  render(tokens = safeMarkedLexer(this.text)) {
    const scrollTop = this.preview.scrollTop;
    const wasFocused = document.activeElement === this.input;
    const text = this.text;
    this.selection = this.getSelection();
    this.appendBreak = false; this.emptyFence = false; this.afterPaste = false;
    this.prefix = ''; this.suffix = ''; this.sourceText = text;
    this.field.reset();
    this.changeMode('reading'); this.input.hidden = true; this.input.value = text;
    this.ranges = new WeakMap();
    this.links = tokens?.links ?? {};
    this.tree.render(text, tokens, () => this.appendAtEnd());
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

  setLabels(labels: Partial<MarkdownEditorLabels>) {
    Object.assign(this.labels, labels);
    this.tree.updateLabels();
  }

  destroy() {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    this.observer.disconnect();
    for (const timer of this.blurTimers) clearTimeout(timer);
    this.blurTimers.clear();
    this.tree.destroy();
    this.highlights.show([]);
    this.showSource(this.text, this.getSelection());
    this.preview.replaceWith(this.input);
  }
}
