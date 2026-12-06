import { isSafeExternalUrl } from './links';
import { taskAtPointer, toggleTask } from './task-toggle';
import type { EditMode, EditorCommand, MarkdownEditorLabels } from './types';
import type { RenderTree } from './render-tree';
import type { SelectionBridge } from './selection-bridge';
import type { Selection } from '../history';

interface CaretEditor {
  readonly mode: EditMode;
  readonly composing: boolean;
  activateLeaf(leaf: HTMLElement, caret: number): void;
  leafShift(leaf: HTMLElement, start: number): number;
  getSelection(): Selection;
  render(): void;
}

export class CaretGeometry {
  constructor(private tree: RenderTree, private bridge: SelectionBridge,
    private editor: CaretEditor, private signal: AbortSignal) {}

  pointerHandlers(actions: { readonly text: string; clearAfterPaste(): void; appendAtEnd(): void;
    applyCommand(command: EditorCommand): boolean }, labels: MarkdownEditorLabels, openExternalUrl: (url: string) => void) {
    const { input, preview } = this.tree;
    let selectedPress: { x: number; y: number } | undefined;
    const pointerDown = (e: PointerEvent) => {
      actions.clearAfterPaste();
      selectedPress = window.getSelection()?.toString() ? { x: e.clientX, y: e.clientY } : undefined;
      this.trackSelectionDrag(e);
    };
    const pointerOver = (e: PointerEvent) => {
      const anchor = e.target instanceof Element && e.target.closest('a');
      if (this.editor.mode === 'reading' && anchor && isSafeExternalUrl(anchor.getAttribute('href') ?? '')) {
        preview.dataset.ctrlHint = labels.externalLinkTooltip;
      }
    };
    const click = (e: MouseEvent) => {
      const samePoint = selectedPress && Math.hypot(e.clientX - selectedPress.x, e.clientY - selectedPress.y) < 3;
      selectedPress = undefined;
      const target = e.target instanceof Element ? e.target : null;
      const anchor = target?.closest('a');
      if (anchor && (e.ctrlKey || e.metaKey) && this.editor.mode === 'reading') {
        e.preventDefault(); e.stopPropagation();
        const url = isSafeExternalUrl(anchor.getAttribute('href') ?? '');
        if (url && !input.disabled && !this.editor.composing) openExternalUrl(url);
        return;
      }
      if (input.disabled || input.readOnly || this.editor.composing || e.target === input) return;
      const marker = this.editor.mode === 'reading' ? taskAtPointer(e, this.tree.taskMarkers) : undefined;
      if (marker !== undefined) {
        e.preventDefault(); e.stopPropagation();
        const next = toggleTask(actions.text, marker, this.editor.getSelection());
        if (next) actions.applyCommand({ ...next, inputType: 'insertReplacementText' });
        preview.focus({ preventScroll: true });
        return;
      }
      this.bridge.click(e, target, !!samePoint, this.editor.mode, actions.appendAtEnd, (leaf, offset) => {
        this.editor.activateLeaf(leaf, offset);
        this.revealClickedCaret(e.clientY);
      });
    };

    return { pointerDown, pointerOver, click,
      pointerOut: () => { delete preview.dataset.ctrlHint; },
      pointerCancel: () => { selectedPress = undefined; },
    };
  }

  resize() {
    if (CSS.supports('field-sizing', 'content')) return;
    // Older WebViews briefly collapse the field while measuring scrollHeight.
    const scrollTop = this.tree.preview.scrollTop;
    this.tree.input.style.height = 'auto';
    const line = parseFloat(getComputedStyle(this.tree.input).lineHeight) || 30;
    this.tree.input.style.height = `${Math.max(1, Math.round(this.tree.input.scrollHeight / line)) * line}px`;
    this.tree.input.scrollTop = 0;
    this.tree.preview.scrollTop = scrollTop;
  }
  moveToNeighbor(down: boolean) {
    const { value, selectionStart: caret } = this.tree.input;
    const edge = down ? value.length : 0;
    if (caret !== edge) {
      if ((down ? value.slice(caret) : value.slice(0, caret)).includes('\n')) return false;
      const [current, boundary] = this.fieldCaretRows([caret, edge]);
      if (Math.abs(current - boundary) > 1) return false;
    }
    const walker = document.createTreeWalker(this.tree.preview, NodeFilter.SHOW_ELEMENT, {
      acceptNode: el => this.tree.ranges.has(el as HTMLElement) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP,
    });
    walker.currentNode = this.tree.input.parentElement!;
    while (down ? walker.nextNode() : walker.previousNode()) {
      const leaf = walker.currentNode as HTMLElement;
      if (leaf.classList.contains('markdown-blank-line')) continue;
      const column = caret - (value.slice(0, caret).lastIndexOf('\n') + 1);
      const { source } = this.tree.ranges.get(leaf)!;
      const lastBreak = Math.max(source.lastIndexOf('\n'), source.lastIndexOf('\r'));
      const lineStart = down ? 0 : lastBreak + 1;
      const firstBreak = source.search(/[\r\n]/);
      const lineEnd = down && firstBreak >= 0 ? firstBreak : source.length;
      this.editor.activateLeaf(leaf, Math.min(lineStart + column, lineEnd));
      this.revealClickedCaret(down ? this.tree.preview.getBoundingClientRect().bottom : this.tree.preview.getBoundingClientRect().top);
      this.tree.input.scrollIntoView({ block: 'nearest' });
      return true;
    }
    return false;
  }
  private mirror?: HTMLDivElement;
  private styleKey = '';
  private columns = 1;
  private lineIndex?: { value: string; columns: number; starts: number[]; rows: number[]; total: number };

  private sourceWindow(value: string, at: number) {
    if (!this.lineIndex || this.lineIndex.value !== value || this.lineIndex.columns !== this.columns) {
      const starts = [], rows = [];
      let total = 0, start = 0;
      while (start <= value.length) {
        starts.push(start); rows.push(total);
        const next = value.indexOf('\n', start);
        const length = (next < 0 ? value.length : next) - start;
        total += Math.max(1, Math.ceil(length / this.columns));
        if (next < 0) break;
        start = next + 1;
      }
      this.lineIndex = { value, columns: this.columns, starts, rows, total };
    }
    const { starts, rows, total } = this.lineIndex;
    let low = 0, high = starts.length;
    while (low + 1 < high) {
      const mid = (low + high) >>> 1;
      if (starts[mid] <= at) low = mid;
      else high = mid;
    }
    const wraps = Math.floor((at - starts[low]) / this.columns);
    return { from: starts[low] + wraps * this.columns, fraction: (rows[low] + wraps) / total };
  }
  private fieldCaretRows(offsets: number[]) {
    const { input } = this.tree;
    const field = input.getBoundingClientRect();
    const style = getComputedStyle(input);
    const key = [field.width, style.font, style.lineHeight, style.letterSpacing, style.direction,
      input.className, this.editor.mode].join('|');
    if (!this.mirror) {
      this.mirror = document.createElement('div');
      this.mirror.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;top:0;left:0';
      this.mirror.append(document.createTextNode(''));
      document.body.append(this.mirror);
    }
    const mirror = this.mirror;
    if (key !== this.styleKey) {
      this.styleKey = key;
      for (const property of 'font line-height letter-spacing white-space overflow-wrap word-break text-indent tab-size padding border box-sizing direction'.split(' ')) {
        mirror.style.setProperty(property, style.getPropertyValue(property));
      }
      mirror.style.width = field.width + 'px';
      const width = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      this.columns = Math.max(1, Math.floor(width / (parseFloat(style.fontSize) * 0.55)) || 1);
    }
    const value = input.value;
    const end = Math.max(...offsets);
    let from = 0, skippedHeight = 0;
    if (this.editor.mode === 'source' && value.length > 65536) {
      const windowStart = Math.max(0, Math.min(...offsets) - 2048);
      // Estimate wrapped rows outside the measured window. Calibrate against
      // the field's actual height, so both ends of a long note stay anchored.
      const window = this.sourceWindow(value, windowStart);
      from = window.from;
      skippedHeight = window.fraction * input.scrollHeight;
    }
    const text = mirror.firstChild as Text;
    text.data = value.slice(from, end + 1) + (end >= value.length ? '\u200b' : '');
    const origin = field.top + skippedHeight - input.scrollTop;
    const range = document.createRange();
    return offsets.map(offset => {
      range.setStart(text, offset - from);
      range.collapse(true);
      const rect = range.getBoundingClientRect();
      return origin + rect.top + rect.height / 2;
    });
  }
  reset() {
    this.lineIndex = undefined;
    if (this.mirror?.firstChild) this.mirror.firstChild.textContent = '';
  }
  destroy() { this.reset(); this.mirror?.remove(); }
  revealClickedCaret(pointerY: number) {
    const viewport = this.tree.preview.getBoundingClientRect();
    const field = this.tree.input.getBoundingClientRect();
    if (field.top >= viewport.top && field.bottom <= viewport.bottom) return;
    const [y] = this.fieldCaretRows([this.tree.input.selectionStart]);
    if (y < viewport.top || y > viewport.bottom) {
      this.tree.preview.scrollTop += y - Math.max(viewport.top + 2, Math.min(pointerY, viewport.bottom - 2));
    }
  }
  trackSelectionDrag(down: PointerEvent) {
    const { preview, input } = this.tree;
    const target = down.target;
    // Chromium treats a drag starting on a link as a URL drag even in reading mode.
    const fromLink = target instanceof Element && target.closest('a');
    if ((this.editor.mode !== 'local' && !(this.editor.mode === 'reading' && fromLink)) || down.button !== 0 || !down.isPrimary || down.pointerType === 'touch' || down.shiftKey ||
        this.editor.composing || input.readOnly || input.disabled || !(target instanceof Element) || target.closest('button')) return;
    const fromInput = target === input;
    let source: number | undefined;
    if (!fromInput) {
      const leaf = target.closest<HTMLElement>('.markdown-leaf');
      if (!leaf || !this.tree.ranges.has(leaf)) return;
      const range = this.tree.ranges.get(leaf)!;
      source = range.start + this.editor.leafShift(leaf, range.start) + this.bridge.clickedOffset(leaf, range.source, down);
    }

    // A textarea selection cannot cross into another DOM node. Leave native
    // single-field scrolling/selection alone until the gesture needs both.
    let generation = this.tree.generation;
    let anchor: ReturnType<SelectionBridge['renderedPoint']>;
    let x = down.clientX, y = down.clientY, frame = 0;
    const drag = new AbortController();
    const update = () => {
      const rect = preview.getBoundingClientRect();
      const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));
      const end = document.caretRangeFromPoint(clamp(x, rect.left + 2, rect.right - 2), clamp(y, rect.top + 2, rect.bottom - 2));
      if (anchor && end && preview.contains(end.startContainer)) {
        window.getSelection()?.setBaseAndExtent(anchor.node, anchor.offset, end.startContainer, end.startOffset);
      }
    };
    const scroll = () => {
      frame = 0;
      if (!anchor?.node.isConnected || generation !== this.tree.generation) { finish(); return; }
      const rect = preview.getBoundingClientRect();
      const distance = y < rect.top + 16 ? y - rect.top - 16 : Math.max(0, y - rect.bottom + 16);
      const before = preview.scrollTop;
      preview.scrollTop += Math.max(-24, Math.min(24, distance));
      update();
      if (preview.scrollTop !== before) frame = requestAnimationFrame(scroll);
    };
    const move = (event: PointerEvent) => {
      if (event.pointerId !== down.pointerId) return;
      if (!event.buttons || generation !== this.tree.generation || input.readOnly || this.editor.composing) { finish(); return; }
      x = event.clientX; y = event.clientY;
      // Read after the browser placed the initial caret, before its first drag update.
      source ??= this.editor.getSelection().start;
      if (!anchor) {
        if (Math.hypot(x - down.clientX, y - down.clientY) < 4) return;
        if (fromInput && document.elementFromPoint(x, y) === input) return;
        preview.setPointerCapture(down.pointerId);
        if (this.editor.mode !== 'reading') this.editor.render();
        generation = this.tree.generation;
        anchor = this.bridge.renderedPoint(source);
        if (!anchor) { finish(); return; }
        preview.focus({ preventScroll: true });
      }
      event.preventDefault();
      update();
      if (!frame) frame = requestAnimationFrame(scroll);
    };
    const finish = () => {
      if (preview.hasPointerCapture(down.pointerId)) preview.releasePointerCapture(down.pointerId);
      cancelAnimationFrame(frame);
      drag.abort();
      this.signal.removeEventListener('abort', finish);
    };
    this.signal.addEventListener('abort', finish, { once: true });
    window.addEventListener('pointermove', move, { capture: true, signal: drag.signal });
    window.addEventListener('pointerup', finish, { capture: true, signal: drag.signal });
    window.addEventListener('blur', finish, { signal: drag.signal });
    window.addEventListener('pointercancel', finish, { signal: drag.signal });
  }
}
