import { element, listeners, setLabel } from './editor/dom';
import type { Links, TokensList } from 'marked';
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
import { wrapSelection } from './editor/autopair';
import { lineEnd, lineEnding } from './editor/line-ops';
import { toggleAlignment } from './editor/table-edit';
import { editingHandlers, smartEnter } from './editor/ergonomics';
import { FindReplaceController, type FindMatch, type FindOptions } from './editor/find-replace';
import { taskAtPointer, toggleTask } from './editor/task-toggle';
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
  private preview = element('div', 'markdown-document');
  private mode: EditMode = 'source';
  private get editing() { return this.mode !== 'reading'; }
  private changeMode(mode: EditMode) {
    if (this.mode === 'reading' && mode !== 'reading' && this.find.query) this.highlights.show([]);
    delete this.preview.dataset.ctrlHint;
    this.mode = mode;
    this.preview.dataset.mode = mode;
  }
  private composing = false;
  private docGeneration = 0;
  private cancelComposition?: () => void;
  // Clicking the writing area after the last line starts a new line on first input.
  private appendBreak = false;
  private emptyFence: 'opening' | 'closing' | undefined;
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
  private replacingMatch = false;
  readonly find: FindReplaceController;
  constructor(private input: HTMLTextAreaElement, options: MarkdownEditorOptions = {}) {
    const signal = this.lifetime.signal;
    const on = listeners(signal);
    const { preview } = this;
    this.field = new FieldCodec(input);
    const editor = this;
    this.find = new FindReplaceController({
      get text() { return editor.text; },
      getSelection: () => this.getSelection(),
      revealRange: (start, end) => this.revealRange(start, end),
      replaceRange: (start, end, replacement) => {
        this.replacingMatch = true;
        try { return this.replaceRange(start, end, replacement); }
        finally { this.replacingMatch = false; }
      },
    }, (matches, active) => this.paintMatches(matches, active));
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
      getSelection: this.getSelection.bind(this), edit: this.edit.bind(this),
      render: this.render.bind(this), renderPaste: this.renderPaste.bind(this),
      resumeAt: this.resumeAt.bind(this), activateLeaf: this.activateLeaf.bind(this),
      applyCommand: this.applyCommand.bind(this), applyFieldEdit: this.applyFieldEdit.bind(this),
      replaceRenderedSelection: this.replaceRenderedSelection.bind(this),
      appendAtEnd: this.appendAtEnd.bind(this), clearAfterPaste: () => { this.afterPaste = false; },
      leafShift: this.leafShift.bind(this), replaceRange: this.replaceRange.bind(this),
    };
    this.tree = new RenderTree(input, preview, actions, this.labels, signal);
    this.bridge = new SelectionBridge(this.tree, actions.leafShift);
    this.caret = new CaretGeometry(this.tree, this.bridge, actions, signal);
    const { tree, field, caret, find } = this;
    input.rows = 1; input.wrap = 'soft';
    preview.tabIndex = 0;
    setLabel(preview, this.labels.markdownBody);
    input.before(preview);
    preview.append(input);
    let width = 0;
    this.observer = new ResizeObserver(() => {
      const next = preview.clientWidth;
      if (next === width) return;
      width = next; tree.fitTables();
      if (this.editing && !input.hidden) caret.resize();
    });
    this.observer.observe(preview);
    on(input, 'input', event => {
      const type = (event as InputEvent).inputType;
      if (!this.applyingCommand && (type === 'insertLineBreak' || type === 'insertParagraph')) {
        const prefix = tree.fences.get(input.parentElement!)?.continuation;
        const at = input.selectionStart;
        if (prefix && input.value[at - 1] === '\n') input.setRangeText(prefix, at, at, 'end');
      }
      field.sync();
      if (!this.composing && !(event as InputEvent).isComposing) this.materializeBreak();
      caret.resize();
      if (find.query && this.editing && !this.composing && !this.replacingMatch) find.refresh();
    });
    on(input, 'compositionstart', () => { this.composing = true; });
    on(input, 'compositionend', () => {
      this.composing = false;
      this.materializeBreak();
      if (find.query) find.refresh();
    });
    on(input, 'blur', () => {
      const timer = setTimeout(() => {
        this.blurTimers.delete(timer);
        // Keep plain notes and the empty-note writing surface immediately editable.
        if (document.activeElement?.closest('.jot-find-bar')) return;
        if (!this.editing || preview.contains(document.activeElement) || this.composing || !input.value) return;
        this.finishReading({ requireMarkdown: true });
      }, 0);
      this.blurTimers.add(timer);
    });
    on(input, 'input', event => {
      if (this.applyingCommand || (event as InputEvent).inputType !== 'insertFromPaste' || this.mode !== 'source') return;
      const registry = this.ranges, pasted = this.text;
      queueMicrotask(() => {
        if (!signal.aborted && registry === this.ranges && this.mode === 'source' && pasted === this.text &&
            !this.composing && !input.disabled) {
          const tokens = safeMarkedLexer(pasted);
          if (isMarkdown(pasted, tokens)) this.renderPaste(tokens);
        }
      });
    });
    const keys = editingHandlers(actions, tree, this.bridge, caret);
    // Text services can insert a character without sending a printable keydown.
    on(input, 'beforeinput', e => {
      if (e.defaultPrevented || !e.cancelable || e.inputType !== 'insertText' || !e.data || e.isComposing ||
          this.composing || input.disabled || input.readOnly || input.selectionStart === input.selectionEnd) return;
      const command = wrapSelection(this.text, this.getSelection(), e.data);
      if (!command) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      this.applyCommand(command, command.inputType, true);
    }, true);
    on(input, 'keydown', e => {
      keys.fieldKey(e);
      // Marked may trim the trailing padding from an empty list marker,
      // leaving the editable caret inside the marker rather than after it.
      if (e.defaultPrevented || e.key !== 'Enter' || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey ||
          e.isComposing || this.composing || input.readOnly || input.disabled || this.mode !== 'local' ||
          !input.closest('li') || input.selectionStart !== input.selectionEnd || !/^(?:\[[ xX]\])?$/.test(input.value)) return;
      const padding = /^[ \t]+(?=[\r\n]|$)/.exec(this.suffix);
      if (!padding) return;
      const text = this.text;
      const end = text.length - this.suffix.length + padding[0].length;
      const exit = smartEnter(text, { start: end, end, direction: 'none' });
      if (exit && exit.text.length < text.length) {
        e.preventDefault();
        this.applyCommand(exit, exit.inputType, true, true);
      }
    });
    on(input, 'paste', keys.fieldPaste);
    on(preview, 'paste', keys.previewPaste);
    on(preview, 'dragstart', e => e.preventDefault());
    const pointer = caret.pointerHandlers(actions, this.labels, url => options.onOpenExternalUrl?.(url));
    on(preview, 'pointerdown', pointer.pointerDown);
    on(preview, 'pointerover', pointer.pointerOver);
    on(preview, 'pointerout', pointer.pointerOut);
    on(preview, 'pointercancel', pointer.pointerCancel);
    on(preview, 'click', e => {
      if (this.mode === 'local' && e.target !== input && !input.disabled && !input.readOnly && !this.composing) {
        const marker = taskAtPointer(e, tree.taskMarkers);
        if (marker !== undefined) {
          e.preventDefault(); e.stopPropagation();
          const text = this.text;
          const active = this.ranges.get(input.parentElement!)!;
          const shift = marker >= active.end ? text.length - tree.text.length : 0;
          const next = toggleTask(text, marker + shift, this.getSelection());
          if (next && this.applyCommand({ ...next, inputType: 'insertReplacementText' })) {
            this.render();
            preview.focus({ preventScroll: true });
          } else input.focus({ preventScroll: true });
          return;
        }
      }
      pointer.click(e);
    });
    on(preview, 'cut', keys.previewCut);
    const beginReadingIME = (target: EventTarget | null) => {
      if (this.mode !== 'reading' || input.readOnly || input.disabled || !(target instanceof Element) || target.closest('button,input')) return false;
      const range = this.getActiveSelection();
      window.getSelection()?.removeAllRanges();
      this.resumeAt(range);
      return true;
    };
    on(preview, 'keydown', e => {
      if ((e.key === 'Process' || e.key === 'Unidentified') && beginReadingIME(e.target)) return;
      if (e.isComposing) return;
      keys.previewKey(e);
    }, true);
    // Some IMEs start on the reading surface without a preceding keydown.
    // Forward the composition boundary to the field that owns undo and save.
    on(preview, 'compositionstart', e => {
      const target = e.target;
      if (!(target instanceof Element) || target === input || !beginReadingIME(target)) return;
      const before = field.fieldSource(), selection = this.getSelection();
      const base = this.prefix.length;
      const generation = this.docGeneration;
      const composition = new AbortController();
      const cleanup = () => {
        composition.abort();
        if (this.cancelComposition === cleanup) {
          this.cancelComposition = undefined;
          this.composing = false;
        }
      };
      this.cancelComposition = cleanup;
      const finish = (event: Event) => {
        if (event.target !== target || generation !== this.docGeneration) return;
        const data = (event as CompositionEvent).data;
        const end = selection.end + field.fieldSource().length - before.length;
        if (data) this.applyFieldEdit({ ...selection, end }, data, 'insertCompositionText');
        else {
          field.setField(before, this.prefix + before + this.suffix, base);
          field.selectField(selection.start - base, selection.end - base, selection.direction);
        }
        if (generation === this.docGeneration) input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data }));
      };
      // The IME can finish on either the original (even detached) node or
      // the now-focused native field. Only the completing target commits.
      target.addEventListener('compositionend', finish, { signal: composition.signal });
      input.addEventListener('compositionend', cleanup, { once: true, signal: composition.signal });
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: e.data }));
    });
  }
  private materializeBreak() {
    if (!this.input.value) return;
    if (this.appendBreak) {
      this.prefix += this.field.newline;
      this.appendBreak = false;
    }
    if (this.emptyFence === 'opening') {
      const cont = this.tree.fences.get(this.input.parentElement!)!.continuation;
      this.prefix += this.field.newline + cont;
      if (cont && this.input.value.includes('\n')) {
        const raw = this.input.value, { selectionStart, selectionEnd } = this.input;
        const shift = (p: number) => p + (raw.slice(0, p).split('\n').length - 1) * cont.length;
        this.input.value = raw.replaceAll('\n', '\n' + cont);
        this.input.setSelectionRange(shift(selectionStart), shift(selectionEnd));
      }
      this.emptyFence = undefined;
    } else if (this.emptyFence === 'closing') {
      const lineStart = Math.max(this.prefix.lastIndexOf('\n'), this.prefix.lastIndexOf('\r')) + 1;
      this.suffix = this.field.newline + this.prefix.slice(lineStart) + this.suffix;
      this.emptyFence = undefined;
    }
  }
  private renderPaste(tokens?: TokensList | null) {
    this.render(tokens);
    this.afterPaste = true;
  }
  get text() { return this.editing ? this.prefix + this.field.fieldSource() + this.suffix : this.sourceText; }
  get currentMode(): EditMode { return this.mode; }
  toggleSourceMode() {
    if (this.mode === 'source') {
      if (this.text) this.render();
    } else {
      const sel = this.getActiveSelection();
      this.edit(0, this.text.length, sel.start);
      this.field.selectField(sel.start, sel.end, sel.direction);
    }
  }
  private beforeSelection?: Selection;
  getSelection(): Selection {
    if (this.beforeSelection) return this.beforeSelection;
    return this.editing ? this.field.getSelection(this.prefix.length) : this.selection;
  }
  getActiveSelection(includeCaret = false): Selection {
    if (this.beforeSelection) return this.beforeSelection;
    if (this.editing) return this.field.getSelection(this.prefix.length);
    return this.bridge.readingSelection(this.selection, this.bridge.renderedSelection(includeCaret));
  }
  getSelectedMarkdown() {
    const { start, end } = this.getActiveSelection(true);
    return start === end ? this.text : this.text.slice(start, end);
  }

  cycleTableAlignment(target?: Selection) {
    if (this.composing || this.input.disabled || this.input.readOnly) return false;
    const text = this.text, selection = target ?? this.getActiveSelection(true);
    const local = this.mode === 'local';
    // A modified full-source field can have a different table structure.
    const refresh = this.mode === 'source' && text !== this.tree.text;
    const focused = document.activeElement === this.input;
    if (refresh) this.finishReading({ focus: false });
    const leaf = local ? this.input.parentElement : this.tree.containing(selection.start, selection.end);
    const cell = leaf?.matches('.table-cell-content') && leaf.closest<HTMLTableCellElement>('th,td');
    const header = cell && cell.closest('table')?.rows[0];
    const first = header && this.tree.leaves(header)[0];
    const headerStart = first ? this.ranges.get(first)?.start : undefined;
    if (refresh) {
      this.showSource(text, selection);
      if (focused) this.input.focus({ preventScroll: true });
    }
    if (!cell || headerStart === undefined) return false;
    const end = lineEnd(text, headerStart), delimiter = end + lineEnding(text, end).length;
    const command = toggleAlignment(text, delimiter, cell.cellIndex, true);
    if (!command) return false;
    const shift = selection.start < delimiter ? 0 : command.text.length - text.length;
    command.selection = { start: selection.start + shift, end: selection.end + shift, direction: selection.direction };
    return this.applyCommand(command, command.inputType, false, local, selection);
  }
  private cancelBlur() {
    for (const timer of this.blurTimers) clearTimeout(timer);
    this.blurTimers.clear();
  }
  private invalidateDocument() {
    this.docGeneration++;
    this.cancelComposition?.();
    this.composing = false;
  }
  set(text: string, selection: Selection) {
    this.invalidateDocument();
    this.cancelBlur();
    this.caret.reset();
    this.appendBreak = false; this.emptyFence = undefined; this.afterPaste = false;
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
    const { tree, input, preview, field } = this;
    const scrollTop = preview.scrollTop;
    const text = this.text;
    const local = !!target;
    let block: HTMLElement | undefined;
    ({ block, start, end, caret } = tree.resolveEditBlock(start, end, caret, target,
      this.editing ? () => this.finishReading({ focus: !takeFocus }) : undefined));
    this.appendBreak = false;
    tree.styleField(local, block);
    this.prefix = text.slice(0, start); this.suffix = text.slice(end); field.setField(text.slice(start, end), text, start);
    this.emptyFence = block && tree.fences.get(block)?.empty;
    this.changeMode(local ? 'local' : start === 0 && end === text.length ? 'source' : 'insertion'); input.hidden = false;
    tree.mountField(start, end, local, block);
    if (takeFocus) input.focus({ preventScroll: true });
    field.selectField(caret, caret);
    this.caret.resize();
    preview.scrollTop = scrollTop;
    input.dispatchEvent(new Event('select'));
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
    const { input, preview } = this;
    const focused = document.activeElement === input;
    this.tree.clear();
    this.ranges = new WeakMap();
    this.prefix = ''; this.suffix = '';
    this.appendBreak = false; this.emptyFence = undefined;
    this.changeMode('source');
    if (input.parentElement !== preview) preview.prepend(input);
    for (const child of [...preview.children]) if (child !== input) child.remove();
    for (const property of ['font-size', 'font-weight', 'line-height', 'font-family', 'min-height']) input.style.removeProperty(property);
    input.hidden = false;
    this.field.setField(text, text);
    this.field.selectField(selection.start, selection.end, selection.direction);
    if (focused) input.focus({ preventScroll: true });
    this.caret.resize();
  }

  // App owns history and persistence; observers see both the old selection and the
  // final selection through the same textarea events as native typing.
  private applyCommand(next: EditorCommand, inputType = next.inputType, fromKeyboard = false, defaultReparse = false, before?: Selection) {
    if (this.composing || this.input.disabled || this.input.readOnly) return false;
    const init = { bubbles: true, inputType };
    if (!this.beforeInput(init, before)) return false;
    const { text, selection } = next;
    const left = this.prefix.length, right = text.length - this.suffix.length;
    const removedLocalPrefix = fromKeyboard && this.mode === 'local' && !text.startsWith(this.prefix);
    const rebindCell = (next.reparse ?? defaultReparse) && this.tree.cellPadding(this.input.parentElement!);
    if (!this.editing) {
      const hadFocus = this.preview.contains(document.activeElement);
      this.sourceText = text; this.selection = selection;
      this.render();
      if (hadFocus && !this.preview.contains(document.activeElement)) this.preview.focus({ preventScroll: true });
    } else if (!rebindCell && selection.start >= left && selection.end <= right && text.startsWith(this.prefix) && text.endsWith(this.suffix)) {
      if (!fromKeyboard) { this.appendBreak = false; this.emptyFence = undefined; }
      this.field.setField(text.slice(left, right), text, left);
      this.field.selectField(selection.start - left, selection.end - left, selection.direction);
    } else {
      this.showSource(text, selection);
    }
    this.applyingCommand = true;
    try { this.input.dispatchEvent(new InputEvent('input', init)); }
    finally { this.applyingCommand = false; }
    if (removedLocalPrefix || (next.reparse ?? defaultReparse)) this.resumeAt(selection);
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
      tree: this.tree, find: this.find, highlights: this.highlights };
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
      render: () => this.finishReading({ retainMatches: true }), setSelection: selection => { this.selection = selection; },
      resumeAt: (selection, focus) => this.resumeAt(selection, focus),
      showSource: (text, selection) => this.showSource(text, selection),
    });
  }
  private beforeInput(init: InputEventInit, selection?: Selection) {
    this.beforeSelection = selection;
    try { return this.input.dispatchEvent(new InputEvent('beforeinput', { ...init, cancelable: true })); }
    finally { this.beforeSelection = undefined; }
  }
  private writeField(range: Selection, replacement: string, init: InputEventInit) {
    const base = this.prefix.length;
    this.field.replaceField(range.start - base, range.end - base, replacement, this.prefix, this.suffix);
    this.input.dispatchEvent(new InputEvent('input', init));
  }
  private applyFieldEdit(range: Selection, replacement: string, inputType: string) {
    const init = { bubbles: true, inputType, data: replacement || null };
    const generation = this.docGeneration;
    if (!this.beforeInput(init) || generation !== this.docGeneration) return false;
    this.writeField(range, replacement, init);
    return true;
  }
  private replaceRenderedSelection(selection: Selection, replacement: string, inputType: string, before = selection,
    finish: 'resume' | 'paste' | 'caret' = 'resume') {
    const init = { bubbles: true, inputType, data: replacement || null };
    // Preserve the live DOM selection and field until the host accepts the edit.
    if (!this.beforeInput(init, before)) return;
    const pasteLeaf = finish === 'paste' && selection.start === selection.end && this.tree.containing(selection.start);
    if (finish === 'caret' || pasteLeaf && this.tree.fences.get(pasteLeaf)?.empty) {
      this.resumeAt(before);
      if (selection.start >= this.prefix.length && selection.end <= this.text.length - this.suffix.length) {
        this.writeField(selection, replacement, init);
        if (finish === 'paste') this.renderPaste();
        return;
      }
    }
    window.getSelection()?.removeAllRanges();
    this.edit(0, this.text.length);
    this.field.selectField(before.start, before.end, before.direction);
    this.input.dispatchEvent(new Event('select'));
    this.writeField(selection, replacement, init);
    if (finish === 'paste') { this.renderPaste(); return; }
    const caret = this.getSelection().end;
    this.render();
    this.resumeAt({ start:caret, end:caret, direction:'none' });
  }
  private resumeAt(selection: Selection, takeFocus = true) {
    if (this.editing) this.render();
    const leaf = this.tree.containing(selection.start, selection.end);
    if (leaf && this.ranges.get(leaf)!.end >= selection.end) {
      this.activateLeaf(leaf, selection.start - this.ranges.get(leaf)!.start, takeFocus);
    } else if (selection.start === selection.end) {
      this.edit(selection.start, selection.end, 0, undefined, takeFocus);
      // Removing the last marker resumes at an insertion point in an empty note.
      if (!this.sourceText) this.changeMode('insertion');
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
  render(tokens?: TokensList | null) { this.finishReading({ tokens }); }

  private finishReading({ tokens, focus = true, requireMarkdown = false, retainMatches = false }: {
    tokens?: TokensList | null; focus?: boolean; requireMarkdown?: boolean; retainMatches?: boolean;
  }) {
    const { tree, input, preview, find } = this;
    const scrollTop = preview.scrollTop;
    const wasFocused = document.activeElement === input;
    const local = this.mode === 'local' && this.ranges.get(input.parentElement!);
    const field = local ? this.field.fieldSource() : '';
    const sameBounds = local && this.prefix.length === local.start && this.suffix.length === tree.text.length - local.end;
    const unchanged = sameBounds && field === local.source;
    const text = unchanged ? tree.text : this.text;
    const selection = this.getSelection();
    if (unchanged && requireMarkdown && !tree.markdown) return;
    if (wasFocused && focus && unchanged) preview.focus({ preventScroll: true });
    const patch = sameBounds && !unchanged && tree.preparePatch(text, field, requireMarkdown);
    if (!unchanged && !patch) {
      if (tokens === undefined) tokens = safeMarkedLexer(text);
      if (requireMarkdown && !isMarkdown(text, tokens)) return;
    }
    this.selection = selection;
    this.appendBreak = false; this.emptyFence = undefined; this.afterPaste = false;
    this.prefix = ''; this.suffix = ''; this.sourceText = text;
    this.field.reset();
    this.changeMode('reading'); input.hidden = true;
    if (unchanged) tree.restoreLocal();
    else if (patch) patch();
    else {
      this.ranges = new WeakMap();
      this.links = tokens?.links ?? {};
      tree.render(text, tokens ?? null, () => this.appendAtEnd());
    }
    input.value = text;
    preview.scrollTop = scrollTop;
    if (find.query && !this.replacingMatch) {
      if (unchanged || retainMatches) this.paintMatches(find.matches, find.index);
      else find.refresh();
    }
    if (wasFocused && focus && !unchanged) preview.focus({ preventScroll: true });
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
    this.invalidateDocument();
    this.lifetime.abort();
    this.observer.disconnect();
    this.cancelBlur();
    this.caret.destroy();
    this.highlights.show([]);
    this.showSource(this.text, this.getSelection());
    this.preview.replaceWith(this.input);
  }
}
