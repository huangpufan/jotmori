import type { Links } from 'marked';
import type { EditMode } from './types';
import type { Selection } from '../history';
import { inlineRuns, sourceBoundary, sourceMap, visibleBoundary } from './offsets';
import type { RenderTree } from './render-tree';

function computeRuns(leaf: HTMLElement, source: string, links: Links) {
  const display = leaf.textContent ?? '';
  if (source === display || leaf.tagName === 'CODE' && display === source + '\n') return [{text: source, start: 0, end: source.length}];
  if (leaf.tagName !== 'CODE') {
    const runs = inlineRuns(source, links, leaf.classList.contains('table-cell-content'));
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

const runCache = new WeakMap<HTMLElement, { source: string; links: Links; runs: ReturnType<typeof computeRuns> }>();

export function offsetRuns(leaf: HTMLElement, source: string, links: Links) {
  const cached = runCache.get(leaf);
  if (cached && cached.source === source && cached.links === links) return cached.runs;
  const runs = computeRuns(leaf, source, links);
  runCache.set(leaf, { source, links, runs });
  return runs;
}

export class SelectionBridge {
  constructor(private tree: RenderTree, private leafShift: (leaf: HTMLElement, start: number) => number) {}

  keyboardSelection(target: Element, selection: Selection, length: number): Selection {
    const block = target.closest<HTMLElement>('.markdown-block');
    if (block) {
      const leaf = this.resolveLeaf(block, target);
      const range = leaf && this.tree.ranges.get(leaf);
      const start = range && leaf ? range.start + this.leafShift(leaf, range.start) : Number(block.dataset.start);
      if (Number.isFinite(start) && (!range || selection.start < start || selection.end > start + range.source.length)) {
        return { start, end: start, direction: 'none' };
      }
    }
    const start = Math.min(length, Math.max(0, selection.start));
    const end = Math.min(length, Math.max(start, selection.end));
    return { start, end, direction: selection.direction };
  }

  click(e: MouseEvent, target: Element | null, samePoint: boolean, mode: EditMode,
    appendAtEnd: () => void, activate: (leaf: HTMLElement, offset: number) => void) {
    const { input, preview } = this.tree;
    const selected = window.getSelection();
    if (selected && !selected.isCollapsed) {
      // Chromium can leave the old range selected on a stationary click inside it.
      if (!samePoint || e.detail !== 1 || e.shiftKey) return;
      selected.removeAllRanges();
    }
    if (!target || target.closest('button')) return;
    let block = target.closest<HTMLElement>('.markdown-block');
    if (target === preview) {
      const bounds = preview.getBoundingClientRect();
      if (e.clientX >= bounds.left + preview.clientWidth) return;
      // The document's padding and the empty paper below a short note are
      // outside its blocks. Resolve the row at the pointer's height.
      const row = [...preview.children].find(el =>
        !el.hasAttribute('hidden') && el.getBoundingClientRect().bottom > e.clientY);
      if (row === input || mode === 'source') {
        input.focus({preventScroll:true});
        const at = this.clickedOffset(input, input.value, e);
        input.setSelectionRange(at, at);
        return;
      }
      if (!row || row.classList.contains('markdown-append')) { appendAtEnd(); return; }
      block = row as HTMLElement;
    }
    const leaf = block && this.resolveLeaf(block, target, e.clientX, e.clientY);
    if (!leaf) {
      if (mode !== 'reading') input.focus({preventScroll:true});
      return;
    }
    e.preventDefault();
    const range = this.tree.ranges.get(leaf)!;
    activate(leaf, this.clickedOffset(leaf, range.source, e));
  }

  resolveLeaf(block: HTMLElement, target: Element, x?: number, y?: number) {
    for (let el: Element | null = target; el && block.contains(el); el = el.parentElement) {
      if (el instanceof HTMLElement && this.tree.ranges.has(el)) return el;
      if (el === block) break;
    }
    const semantic = target.closest<HTMLElement>('li,td,th,pre,blockquote');
    const scope = semantic && block.contains(semantic) ? semantic : block;
    const candidates = this.tree.leaves(scope);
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
  renderedSelection(): Selection | undefined {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return;
    const range = selection.getRangeAt(0);
    if (!this.tree.preview.contains(range.startContainer) || !this.tree.preview.contains(range.endContainer)) return;
    if (this.tree.input.contains(range.startContainer) || this.tree.input.contains(range.endContainer)) return;
    const leaves = this.tree.leaves(this.tree.preview).filter(el => !el.contains(this.tree.input) && range.intersectsNode(el));
    if (!leaves.length) return;
    const first = leaves[0], last = leaves[leaves.length - 1];
    const position = (leaf: HTMLElement, node: Node, offset: number, end: boolean) => {
      const range = this.tree.ranges.get(leaf)!;
      const shift = this.leafShift(leaf, range.start);
      if (!leaf.contains(node)) return (end ? range.end : range.start) + shift;
      return range.start + shift + this.sourceOffset(leaf, node, offset);
    };
    const start = position(first, range.startContainer, range.startOffset, false);
    const end = position(last, range.endContainer, range.endOffset, true);
    if (end <= start) return;
    const backward = selection.anchorNode === range.endContainer && selection.anchorOffset === range.endOffset;
    return { start, end, direction: backward ? 'backward' : 'forward' };
  }
  private offsetRuns(leaf: HTMLElement) {
    return offsetRuns(leaf, this.tree.ranges.get(leaf)!.source, this.tree.linksFor(leaf));
  }

  restoreSelection(selection: Selection) {
    if (selection.start !== selection.end) {
      const start = this.renderedPoint(selection.start), end = this.renderedPoint(selection.end);
      if (start && end) {
        this.tree.preview.focus({ preventScroll: true });
        const [anchor, focus] = selection.direction === 'backward' ? [end, start] : [start, end];
        window.getSelection()?.setBaseAndExtent(anchor.node, anchor.offset, focus.node, focus.offset);
        const restored = this.renderedSelection();
        if (restored?.start === selection.start && restored.end === selection.end) return true;
        window.getSelection()?.removeAllRanges();
      }
    }
    return false;
  }
  sourceOffset(leaf: HTMLElement, node: Node, offset: number) {
    const prefix = document.createRange();
    prefix.selectNodeContents(leaf); prefix.setEnd(node, offset);
    return sourceBoundary(this.offsetRuns(leaf), prefix.toString().length, node instanceof Text && offset < node.length);
  }
  renderedPoint(at: number) {
    const leaf = this.tree.containing(at);
    if (!leaf) return;
    let left = visibleBoundary(this.offsetRuns(leaf), at - this.tree.ranges.get(leaf)!.start);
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
  clickedOffset(block: HTMLElement, source: string, event: MouseEvent) {
    const field = block === this.tree.input || block.contains(this.tree.input);
    const rect = (field ? this.tree.input : block).getBoundingClientRect();
    if (event.clientY < rect.top) return 0;
    if (event.clientY >= rect.bottom) return field ? this.tree.input.value.length : source.length;
    const x = Math.max(rect.left + 1, Math.min(event.clientX, rect.right - 1));
    if (field) {
      const caret = document.caretPositionFromPoint?.(x, event.clientY);
      if (caret?.offsetNode === this.tree.input) return caret.offset;
      return event.clientX <= rect.left ? 0 : this.tree.input.value.length;
    }
    const caret = document.caretRangeFromPoint(x, event.clientY);
    if (!caret || !block.contains(caret.startContainer)) return source.length;
    return this.sourceOffset(block, caret.startContainer, caret.startOffset);
  }
}
